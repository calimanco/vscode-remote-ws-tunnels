import http from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import type { Duplex } from 'node:stream';
import { WebSocketServer } from 'ws';
import { AuthorizationError, createAuthorizer } from './authz';
import { loadConfig } from './config';
import type { GatewayConfig } from './config';
import { createDriver } from './drivers/factory';
import type { ContainerDriver, TargetEndpoint } from './drivers/types';
import { attachHeartbeat } from './heartbeat';
import { relayWebSocket } from './relay';
import { ServerInstaller } from './serverInstaller';
import { SessionManager } from './sessions';
import type { Session, SessionRequest } from './sessions';

let config!: GatewayConfig;
let driver!: ContainerDriver;
let sessions!: SessionManager;
let wss!: WebSocketServer;
let server!: http.Server;

function log(message: string, ...args: unknown[]): void {
	console.log(`[gateway] ${message}`, ...args);
}

async function start(): Promise<void> {
	config = await loadConfig();
	driver = await createDriver(config, log);
	const authorizer = createAuthorizer(config, log);
	const installer = new ServerInstaller(config, log);
	sessions = new SessionManager(driver, config, installer, authorizer, log);
	wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 64 * 1024 * 1024 });

	server = http.createServer((req, res) => {
		void handleRequest(req, res);
	});
	server.on('upgrade', (req, socket, head) => {
		// The socket is detached from the HTTP server's error handling once the
		// 'upgrade' event fires; an unhandled 'error' event would take the
		// gateway down.
		socket.on('error', (err: Error) => {
			log(`upgrade socket error: ${err.message}`);
		});
		// handleUpgrade is async; never leave its rejection unhandled, or a
		// malformed request can terminate the process.
		void handleUpgrade(req, socket, head).catch((err: unknown) => {
			const message = err instanceof Error ? err.message : String(err);
			log(`upgrade failed: ${message}`);
			if (!socket.destroyed) {
				socket.destroy();
			}
		});
	});
	server.listen(config.port, config.host, () => {
		log(`listening on ${config.host}:${config.port} (driver=${driver.kind})`);
		if (config.prepareCommand) {
			log('using PREPARE_COMMAND instead of the built-in VS Code Server installer');
		} else {
			log(`VS Code Server download template: ${config.serverDownloadUrlTemplate}`);
			log(`VS Code Server cache dir: ${config.serverCacheDir}`);
		}
	});

	const shutdown = (signal: string): void => {
		log(`received ${signal}; shutting down`);
		sessions.close();
		wss.close();
		server.close(() => process.exit(0));
		setTimeout(() => process.exit(1), 5000).unref();
	};
	process.once('SIGINT', () => shutdown('SIGINT'));
	process.once('SIGTERM', () => shutdown('SIGTERM'));
}

async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
	try {
		const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);

		if (req.method === 'GET' && url.pathname === '/health') {
			sendJson(res, 200, { ok: true, driver: driver.kind });
			return;
		}

		const statusMatch = /^\/tunnel\/([^/]+)\/status$/.exec(url.pathname);
		if (req.method === 'GET' && statusMatch) {
			const session = sessions.get(statusMatch[1]);
			const token = url.searchParams.get('token') ?? '';
			if (!session || !safeEqual(token, session.wsToken)) {
				throw new HttpError(401, 'unauthorized');
			}
			if (!sessions.hasActiveConnections(session) && !await sessions.isReachable(session, 3)) {
				log(`tunnel ${session.id} status: target ${session.host}:${session.port} is unreachable`);
				throw new HttpError(410, 'target server is not reachable');
			}
			sendJson(res, 200, { ok: true });
			return;
		}

		if (req.method === 'POST' && url.pathname === '/v1/sessions') {
			const token = readBearerToken(req);
			if (config.authzUrl && !token) {
				throw new HttpError(401, 'missing bearer token');
			}
			const request = parseSessionRequest(await readJson(req));
			const session = await sessions.prepare(request, token ?? '');
			sendJson(res, 201, {
				wsUrl: buildWsUrl(req, session),
				connectionToken: session.connectionToken,
			});
			return;
		}

		throw new HttpError(404, 'not found');
	} catch (err) {
		const status = err instanceof HttpError
			? err.statusCode
			: err instanceof AuthorizationError
				? err.statusCode
				: 502;
		const message = err instanceof Error ? err.message : String(err);
		log(`request failed: ${message}`);
		if (!res.headersSent) {
			sendJson(res, status, { error: message });
		} else {
			res.end();
		}
	}
}

async function handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
	let url: URL;
	try {
		url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
	} catch {
		// A malformed Host header or request target must not throw here: this is
		// reachable before authentication, so an uncaught error is a remote DoS.
		rejectUpgrade(socket, 400, 'Bad Request');
		return;
	}
	const match = /^\/tunnel\/([^/]+)$/.exec(url.pathname);
	if (!match) {
		rejectUpgrade(socket, 404, 'Not Found');
		return;
	}

	const session = sessions.get(match[1]);
	const token = url.searchParams.get('token') ?? '';
	if (!session || !safeEqual(token, session.wsToken)) {
		rejectUpgrade(socket, 401, 'Unauthorized');
		return;
	}

	let endpoint: TargetEndpoint;
	try {
		endpoint = await sessions.connect(session);
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		log(`tunnel ${session.id} target unavailable: ${message}`);
		if (!socket.destroyed) {
			rejectUpgrade(socket, 502, 'Bad Gateway');
		}
		return;
	}
	if (socket.destroyed) {
		return;
	}

	wss.handleUpgrade(req, socket, head, (ws) => {
		attachHeartbeat(ws, config.wsHeartbeatIntervalMs);
		sessions.acquire(session);
		let released = false;
		const release = () => {
			if (!released) {
				released = true;
				sessions.release(session);
			}
		};
		ws.once('close', release);
		log(`tunnel ${session.id} connected -> ${endpoint.address}:${session.port}`);
		relayWebSocket(ws, endpoint.address, session.port, log, release);
	});
}

function rejectUpgrade(socket: Duplex, status: number, reason: string): void {
	if (socket.destroyed) {
		return;
	}
	const response = `HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`;
	// Destroying immediately can discard the queued response; flush it first,
	// but never let a client that stops reading hold the socket open.
	const timer = setTimeout(() => socket.destroy(), 1_000);
	timer.unref();
	socket.write(response, () => {
		clearTimeout(timer);
		socket.destroy();
	});
}

function readBearerToken(req: IncomingMessage): string | undefined {
	const header = req.headers.authorization;
	if (typeof header !== 'string') {
		return undefined;
	}
	const match = /^Bearer\s+(.+)$/i.exec(header.trim());
	return match?.[1]?.trim() || undefined;
}

function safeEqual(actual: string, expected: string): boolean {
	const a = Buffer.from(actual);
	const b = Buffer.from(expected);
	return a.length === b.length && timingSafeEqual(a, b);
}

function readJson(req: IncomingMessage): Promise<unknown> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		let size = 0;
		let settled = false;
		const fail = (err: Error) => {
			if (!settled) {
				settled = true;
				reject(err);
			}
		};

		req.on('data', (chunk: Buffer) => {
			size += chunk.length;
			if (size > 1024 * 1024) {
				fail(new HttpError(413, 'request body too large'));
				req.destroy();
				return;
			}
			chunks.push(chunk);
		});
		req.on('end', () => {
			if (settled) {
				return;
			}
			settled = true;
			try {
				const text = Buffer.concat(chunks).toString('utf8');
				resolve(text ? JSON.parse(text) as unknown : {});
			} catch {
				reject(new HttpError(400, 'invalid JSON'));
			}
		});
		req.on('error', err => fail(err));
	});
}

function parseSessionRequest(value: unknown): SessionRequest {
	if (!value || typeof value !== 'object') {
		throw new HttpError(400, 'body must be a JSON object');
	}
	const record = value as Record<string, unknown>;
	const target = readString(record.target);
	const commit = readString(record.commit);
	const clientSessionId = readString(record.clientSessionId);
	if (!target) {
		throw new HttpError(400, "'target' is required");
	}
	if (!commit) {
		throw new HttpError(400, "'commit' is required");
	}
	if (!clientSessionId) {
		throw new HttpError(400, "'clientSessionId' is required");
	}
	return { target, commit, quality: readString(record.quality) ?? 'stable', clientSessionId };
}

function readString(value: unknown): string | undefined {
	return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function buildWsUrl(req: IncomingMessage, session: Session): string {
	const base = config.publicUrl ? normalizeWsUrl(config.publicUrl) : inferWsUrl(req);
	return `${base.replace(/\/+$/, '')}/tunnel/${session.id}?token=${encodeURIComponent(session.wsToken)}`;
}

function inferWsUrl(req: IncomingMessage): string {
	const forwarded = req.headers['x-forwarded-proto'];
	const secure = forwarded === 'https' || (Array.isArray(forwarded) && forwarded.includes('https'));
	return `${secure ? 'wss' : 'ws'}://${req.headers.host ?? `localhost:${config.port}`}`;
}

function normalizeWsUrl(value: string): string {
	if (value.startsWith('https://')) {
		return `wss://${value.slice('https://'.length)}`;
	}
	if (value.startsWith('http://')) {
		return `ws://${value.slice('http://'.length)}`;
	}
	return value;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
	const json = JSON.stringify(body);
	res.writeHead(status, {
		'content-type': 'application/json; charset=utf-8',
		'content-length': Buffer.byteLength(json),
	});
	res.end(json);
}

class HttpError extends Error {
	constructor(readonly statusCode: number, message: string) {
		super(message);
	}
}

start().catch(error => {
	console.error('[gateway] failed to start:', error);
	process.exit(1);
});
