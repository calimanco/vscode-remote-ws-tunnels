import { randomBytes } from 'node:crypto';
import net from 'node:net';
import { AuthorizationError, describeTarget } from './authz';
import type { Authorizer } from './authz';
import type { GatewayConfig } from './config';
import type { ContainerDriver, TargetContainer, TargetEndpoint } from './drivers';
import type { ServerInstaller } from './serverInstaller';

export interface SessionRequest {
	readonly target: string;
	readonly commit: string;
	readonly quality: string;
	readonly clientSessionId: string;
}

export interface Session extends SessionRequest {
	readonly id: string;
	readonly wsToken: string;
	readonly connectionToken: string;
	readonly host: string;
	readonly port: number;
	readonly subject: string;
	readonly uri: string;
	readonly expiresAt: number | undefined;
}

type Log = (message: string, ...args: unknown[]) => void;

export class SessionManager {
	private readonly sessions = new Map<string, Session>();
	private readonly sessionsByKey = new Map<string, Session>();
	private readonly usedPorts = new Set<number>();
	private preparationQueue: Promise<unknown> = Promise.resolve();

	constructor(
		private readonly driver: ContainerDriver,
		private readonly config: GatewayConfig,
		private readonly installer: ServerInstaller,
		private readonly authorizer: Authorizer,
		private readonly log: Log,
	) { }

	async prepare(request: SessionRequest, token: string): Promise<Session> {
		return this.enqueue(() => this.prepareExclusive(request, token));
	}

	get(id: string): Session | undefined {
		const session = this.sessions.get(id);
		if (!session || isExpired(session)) {
			return undefined;
		}
		return session;
	}

	async connect(session: Session): Promise<TargetEndpoint> {
		const endpoint = await this.driver.connect(session.uri);
		if (endpoint.uri !== session.uri) {
			throw new Error('driver.connect() returned a different target');
		}
		return endpoint;
	}

	private enqueue<T>(task: () => Promise<T>): Promise<T> {
		const result = this.preparationQueue.then(task, task);
		this.preparationQueue = result.then(() => undefined, () => undefined);
		return result;
	}

	private async prepareExclusive(request: SessionRequest, token: string): Promise<Session> {
		const container = await this.driver.resolve(request.target);
		const decision = await this.authorizer.authorize({
			token,
			target: request.target,
			action: 'session.create',
			driver: this.driver.kind,
			address: container.address,
			uri: container.uri,
			resource: describeTarget(container),
		});
		if (!decision.allow) {
			this.log(`authorization denied for target '${request.target}'${decision.reason ? `: ${decision.reason}` : ''}`);
			throw new AuthorizationError(403, 'target is not authorized');
		}
		if (!decision.subject) {
			throw new AuthorizationError(503, 'authorization decision is missing subject');
		}

		const subject = decision.subject;
		const expiresAt = decision.ttlSeconds ? Date.now() + decision.ttlSeconds * 1000 : undefined;
		const key = sessionKey(request, subject, container.uri);
		const existing = this.sessionsByKey.get(key);
		if (existing
			&& existing.subject === subject
			&& existing.uri === container.uri
			&& !isExpired(existing)
			&& await isPortOpen(existing.host, existing.port)) {
			return existing;
		}
		if (existing) {
			this.sessions.delete(existing.id);
			this.sessionsByKey.delete(key);
			this.usedPorts.delete(existing.port);
		}

		return this.createSession(request, container, subject, expiresAt, key);
	}

	private async createSession(
		request: SessionRequest,
		container: TargetContainer,
		subject: string,
		expiresAt: number | undefined,
		key: string,
	): Promise<Session> {
		const port = await this.allocatePort(container.address);
		const connectionToken = randomToken().toUpperCase();
		const sessionId = randomToken(16);

		try {
			if (this.config.prepareCommand) {
				this.log(`preparing target '${request.target}' (${container.name}, commit ${request.commit}, port ${port})`);
				const result = await container.exec(['sh', '-c', this.config.prepareCommand], {
					env: {
						PORT: String(port),
						RWT_CONNECTION_TOKEN: connectionToken,
						RWT_COMMIT: request.commit,
						RWT_QUALITY: request.quality,
						RWT_CLIENT_SESSION_ID: request.clientSessionId,
						RWT_TARGET: request.target,
					},
				});
				if (result.exitCode !== 0) {
					throw new Error(`prepare command failed with exit code ${result.exitCode}: ${result.stdout.trim().slice(-500)}`);
				}
			} else {
				await this.installer.ensureServer(container, {
					commit: request.commit,
					quality: request.quality,
					port,
					connectionToken,
					sessionId,
				});
			}

			try {
				await waitForPort(container.address, port, this.config.readyTimeoutMs);
			} catch (err) {
				if (!this.config.prepareCommand) {
					const log = await this.installer.readLog(container, sessionId).catch(() => '');
					const message = err instanceof Error ? err.message : String(err);
					throw new Error(`${message}\nserver log:\n${log.slice(-2000)}`, { cause: err });
				}
				throw err;
			}

			const session: Session = {
				...request,
				id: sessionId,
				wsToken: randomToken(32),
				connectionToken,
				host: container.address,
				port,
				subject,
				uri: container.uri,
				expiresAt,
			};
			this.sessions.set(session.id, session);
			this.sessionsByKey.set(key, session);
			this.log(`session ${session.id} ready: ${container.name} (${session.host}:${session.port}, client ${session.clientSessionId}, subject ${session.subject})`);
			return session;
		} catch (err) {
			this.usedPorts.delete(port);
			throw err;
		}
	}

	private async allocatePort(host: string): Promise<number> {
		const start = this.config.targetPort;
		for (let offset = 0; offset < 100; offset++) {
			const port = start + offset;
			if (this.usedPorts.has(port) || await isPortOpen(host, port)) {
				continue;
			}
			this.usedPorts.add(port);
			return port;
		}
		throw new Error(`no free target port in range ${start}-${start + 99} on ${host}`);
	}
}

function sessionKey(request: SessionRequest, subject: string, uri: string): string {
	return `${uri}\u0000${request.commit}\u0000${subject}\u0000${request.clientSessionId}`;
}

function isExpired(session: Session): boolean {
	return session.expiresAt !== undefined && Date.now() >= session.expiresAt;
}

function randomToken(bytes = 32): string {
	return randomBytes(bytes).toString('hex');
}

function isPortOpen(host: string, port: number): Promise<boolean> {
	return new Promise(resolve => {
		const socket = net.createConnection({ host, port });
		const finish = (open: boolean) => {
			socket.destroy();
			resolve(open);
		};
		socket.setTimeout(500, () => finish(false));
		socket.once('connect', () => finish(true));
		socket.once('error', () => finish(false));
	});
}

async function waitForPort(host: string, port: number, timeoutMs: number): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await isPortOpen(host, port)) {
			return;
		}
		await new Promise(resolve => setTimeout(resolve, 200));
	}
	throw new Error(`target ${host}:${port} did not become ready within ${timeoutMs}ms`);
}
