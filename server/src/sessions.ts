import { createHash, randomBytes } from 'node:crypto';
import net from 'node:net';
import { AuthorizationError, DEFAULT_SUBJECT, describeTarget } from './authz';
import type { Authorizer } from './authz';
import type { GatewayConfig } from './config';
import type { ContainerDriver, TargetContainer, TargetEndpoint } from './drivers/types';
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
	readonly pid: number | undefined;
	readonly controlFile: string | undefined;
	readonly container: TargetContainer;
}

type Log = (message: string, ...args: unknown[]) => void;

export class SessionManager {
	private readonly sessions = new Map<string, Session>();
	private readonly sessionsByKey = new Map<string, Session>();
	private readonly usedPorts = new Map<string, Set<number>>();
	private readonly activeConnections = new Map<string, number>();
	private readonly sweepTimer: NodeJS.Timeout;
	private preparationQueue: Promise<unknown> = Promise.resolve();

	constructor(
		private readonly driver: ContainerDriver,
		private readonly config: GatewayConfig,
		private readonly installer: ServerInstaller,
		private readonly authorizer: Authorizer,
		private readonly log: Log,
	) {
		this.sweepTimer = setInterval(() => {
			void this.enqueue(async () => {
				await this.sweepExpired();
			}).catch(err => {
				const message = err instanceof Error ? err.message : String(err);
				this.log(`session sweep failed: ${message}`);
			});
		}, 60_000);
		this.sweepTimer.unref();
	}

	close(): void {
		clearInterval(this.sweepTimer);
	}

	acquire(session: Session): void {
		this.activeConnections.set(session.id, (this.activeConnections.get(session.id) ?? 0) + 1);
	}

	release(session: Session): void {
		const count = this.activeConnections.get(session.id) ?? 0;
		if (count <= 1) {
			this.activeConnections.delete(session.id);
		} else {
			this.activeConnections.set(session.id, count - 1);
		}
	}

	private isActive(session: Session): boolean {
		return (this.activeConnections.get(session.id) ?? 0) > 0;
	}

	hasActiveConnections(session: Session): boolean {
		return this.isActive(session);
	}

	async isReachable(session: Session, attempts = 3): Promise<boolean> {
		for (let attempt = 0; attempt < attempts; attempt++) {
			if (await isPortOpen(session.host, session.port)) {
				return true;
			}
			if (attempt < attempts - 1) {
				await delay(200);
			}
		}
		return false;
	}

	async prepare(request: SessionRequest, token: string): Promise<Session> {
		return this.enqueue(() => this.prepareExclusive(request, token));
	}

	get(id: string): Session | undefined {
		const session = this.sessions.get(id);
		if (!session) {
			return undefined;
		}
		// An expired session with live tunnels stays valid so an ongoing VS Code
		// window is not disturbed; cleanup happens once it becomes idle.
		if (isExpired(session) && !this.isActive(session)) {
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

		const rawSubject = decision.subject?.trim();
		const subject = rawSubject || DEFAULT_SUBJECT;
		if (!rawSubject) {
			this.log(`authorization decision for target '${request.target}' has no subject; defaulting to '${DEFAULT_SUBJECT}'`);
		}

		// An authz-provided TTL wins; otherwise use the gateway's fallback so
		// sessions without an explicit TTL are still cleaned up eventually.
		const ttlSeconds = decision.ttlSeconds ?? this.config.sessionTtlSeconds;
		const expiresAt = ttlSeconds > 0 ? Date.now() + ttlSeconds * 1000 : undefined;
		const key = sessionKey(request, subject, container.uri);
		const existing = this.sessionsByKey.get(key);
		if (existing
			&& existing.subject === subject
			&& existing.uri === container.uri
			&& (!isExpired(existing) || this.isActive(existing))
			&& await isPortOpen(existing.host, existing.port)) {
			this.log(`session ${existing.id} reused for target '${request.target}' (client ${request.clientSessionId}, subject ${subject})`);
			return existing;
		}
		if (existing) {
			await this.removeSession(existing, isExpired(existing) ? 'expired' : 'target-unreachable');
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
		let port: number | undefined;
		let pid: number | undefined;
		let controlFile: string | undefined;
		let connectionToken = randomToken().toUpperCase();
		let sessionId = randomToken(16);

		try {
			if (this.config.prepareCommand) {
				port = await this.allocatePort(container.address);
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
				await waitForPort(container.address, port, this.config.readyTimeoutMs);
			} else {
				const keyHash = createHash('sha256').update(key).digest('hex').slice(0, 32);
				controlFile = this.installer.controlFile(keyHash);
				const control = await this.installer.loadControl(container, controlFile).catch(() => undefined);
				let reused = false;
				if (control
					&& control.commit === request.commit
					&& control.quality === request.quality
					&& control.subject === subject
					&& control.uri === container.uri) {
					try {
						reused = await isPortOpen(container.address, control.port)
							&& await this.installer.isPidAlive(container, control.pid);
					} catch {
						reused = false;
					}
					if (reused) {
						port = control.port;
						pid = control.pid;
						connectionToken = control.token;
						sessionId = control.sessionId;
						this.log(`reusing target server ${sessionId} on ${container.address}:${port}`);
					}
				}
				if (!reused) {
					const started = await this.installer.ensureServer(container, {
						commit: request.commit,
						quality: request.quality,
						connectionToken,
						sessionId,
						subject,
						uri: container.uri,
						controlFile,
						portStart: this.config.dynamicPort.start,
						portEnd: this.config.dynamicPort.end,
						reconnectionGraceTimeSeconds: this.config.reconnectionGraceTimeSeconds,
					});
					port = started.port;
					pid = started.pid;
				}
			}

			if (port === undefined) {
				throw new Error('session did not get a target port');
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
				pid,
				controlFile,
				container,
			};
			this.sessions.set(session.id, session);
			this.sessionsByKey.set(key, session);
			this.log(`session ${session.id} ready: ${container.name} (${session.host}:${session.port}, client ${session.clientSessionId}, subject ${session.subject})`);
			return session;
		} catch (err) {
			if (this.config.prepareCommand && port !== undefined) {
				this.releasePort(container.address, port);
			}
			throw err;
		}
	}

	private async allocatePort(host: string): Promise<number> {
		const start = this.config.targetPort;
		const used = this.usedPortsFor(host);
		for (let offset = 0; offset < 100; offset++) {
			const port = start + offset;
			if (used.has(port) || await isPortOpen(host, port)) {
				continue;
			}
			used.add(port);
			return port;
		}
		throw new Error(`no free target port in range ${start}-${start + 99} on ${host}`);
	}

	private usedPortsFor(host: string): Set<number> {
		let ports = this.usedPorts.get(host);
		if (!ports) {
			ports = new Set();
			this.usedPorts.set(host, ports);
		}
		return ports;
	}

	private releasePort(host: string, port: number): void {
		const ports = this.usedPorts.get(host);
		if (!ports) {
			return;
		}
		ports.delete(port);
		if (ports.size === 0) {
			this.usedPorts.delete(host);
		}
	}

	private async removeSession(session: Session, reason: string): Promise<void> {
		const key = sessionKey(session, session.subject, session.uri);
		const known = this.sessions.get(session.id) === session || this.sessionsByKey.get(key) === session;
		if (!known) {
			return;
		}
		this.sessions.delete(session.id);
		if (this.sessionsByKey.get(key) === session) {
			this.sessionsByKey.delete(key);
		}
		this.releasePort(session.host, session.port);
		this.log(`session ${session.id} removed (${reason}); released ${session.host}:${session.port}`);
		if (session.controlFile !== undefined) {
			// auto-shutdown may already have stopped the server; in that case only
			// remove the control file and do not risk killing a reused pid.
			const reachable = await isPortOpen(session.host, session.port);
			try {
				await this.installer.stopServer(session.container, session.controlFile, reachable ? session.pid : 0);
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				this.log(`failed to stop target server for session ${session.id}: ${message}`);
			}
		}
	}

	private async sweepExpired(): Promise<void> {
		for (const session of [...this.sessions.values()]) {
			if (isExpired(session) && !this.isActive(session)) {
				await this.removeSession(session, 'expired');
			}
		}
	}
}

function sessionKey(request: SessionRequest, subject: string, uri: string): string {
	return `${uri}\u0000${request.commit}\u0000${request.quality}\u0000${subject}`;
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

function delay(ms: number): Promise<void> {
	return new Promise(resolve => setTimeout(resolve, ms));
}
