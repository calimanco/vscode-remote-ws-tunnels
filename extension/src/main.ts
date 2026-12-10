import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as https from 'node:https';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { EventEmitter } from 'node:events';

const CONFIG_SECTION = 'remoteWsTunnels';
const CONFIG_KEY = 'tunnels';
const OPEN_COMMAND = 'remoteWsTunnels.open';
const PREPARE_TIMEOUT_MS = 600_000;
// vscode.env.sessionId is a fixed placeholder when telemetry is disabled,
// so append a per-extension-host nonce to keep windows distinct.
const CLIENT_SESSION_ID = `${vscode.env.sessionId}-${randomUUID()}`;

interface TunnelConfig {
	readonly prefix: string;
	readonly address: string;
	readonly token?: string;
	readonly secure: boolean;
}

interface ProductInfo {
	readonly commit: string;
	readonly quality: string;
}

interface PreparedSession {
	readonly wsUrl: string;
	readonly connectionToken: string;
}

interface JsonResponse {
	readonly statusCode: number;
	readonly body: string;
}

class GatewayUnauthorizedError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'GatewayUnauthorizedError';
	}
}

let unauthorizedPromptShown = false;

function makeEvent<T>(emitter: EventEmitter, name: string): vscode.Event<T> {
	return (listener, thisArgs, disposables) => {
		const wrapped = (value: T) => listener.call(thisArgs, value);
		emitter.on(name, wrapped);
		const disposable = { dispose: () => emitter.removeListener(name, wrapped) };
		disposables?.push(disposable);
		return disposable;
	};
}

class TunnelPipe {
	private readonly _ws: WebSocket | undefined;
	private _open = false;
	private _pending: Uint8Array[] = [];
	private _closedByClient = false;
	private readonly onConnectionLost: (() => void) | undefined;
	readonly onDidReceiveMessage: vscode.Event<Uint8Array>;
	readonly onDidEnd: vscode.Event<void>;
	readonly onDidClose: vscode.Event<Error | undefined>;

	constructor(url: string, onConnectionLost?: () => void) {
		this.onConnectionLost = onConnectionLost;
		const emitter = new EventEmitter();
		let closed = false;
		const close = (err?: Error) => {
			if (closed) { return; }
			closed = true;
			emitter.emit('end');
			emitter.emit('close', err);
		};
		let notified = false;
		const notifyConnectionLost = () => {
			if (notified || this._closedByClient) { return; }
			notified = true;
			this.onConnectionLost?.();
		};

		// undici throws "Sent before connected." for send() during CONNECTING —
		// and the core writes its HTTP upgrade request immediately after
		// makeConnection(), so bytes must be queued until the socket is OPEN.
		this._open = false;
		this._pending = [];
		let ws: WebSocket | undefined;
		try {
			ws = new WebSocket(url);
			ws.binaryType = 'arraybuffer';
		} catch (err) {
			queueMicrotask(() => {
				close(err instanceof Error ? err : new Error(String(err)));
				notifyConnectionLost();
			});
		}
		this._ws = ws;
		if (ws) {
			ws.addEventListener('open', () => {
				this._open = true;
				for (const d of this._pending) { try { ws.send(d); } catch { /* ignore */ } }
				this._pending = [];
			});
			ws.addEventListener('message', (event) => {
				const data = (event.data instanceof ArrayBuffer)
					? new Uint8Array(event.data)
					: new TextEncoder().encode(String(event.data));
				emitter.emit('message', data);
			});
			ws.addEventListener('close', () => {
				close(undefined);
				notifyConnectionLost();
			});
			ws.addEventListener('error', () => {
				close(new Error('remote-ws-tunnels: websocket error'));
				notifyConnectionLost();
			});
		}

		this.onDidReceiveMessage = makeEvent(emitter, 'message');
		this.onDidEnd = makeEvent(emitter, 'end');
		this.onDidClose = makeEvent(emitter, 'close');
	}

	send(data: Uint8Array): void {
		const ws = this._ws;
		if (!ws) { return; }
		if (!this._open) { this._pending.push(data.slice()); return; }
		try { ws.send(data); } catch { /* ignore */ }
	}

	end(): void {
		this._closedByClient = true;
		try { this._ws?.close(); } catch { /* ignore */ }
	}

	drain(): Promise<void> {
		return Promise.resolve();
	}
}

function readTunnels(): TunnelConfig[] {
	const configured = vscode.workspace.getConfiguration(CONFIG_SECTION).get<unknown>(CONFIG_KEY, []);
	if (!Array.isArray(configured)) {
		console.error(`[remote-ws-tunnels] '${CONFIG_SECTION}.${CONFIG_KEY}' must be an array; no tunnels registered.`);
		return [];
	}

	const prefixes = new Set<string>();
	const tunnels: TunnelConfig[] = [];
	for (const entry of configured) {
		const tunnel = normalizeTunnel(entry);
		if (!tunnel) { continue; }
		if (prefixes.has(tunnel.prefix)) {
			console.warn(`[remote-ws-tunnels] duplicate prefix '${tunnel.prefix}' ignored.`);
			continue;
		}
		prefixes.add(tunnel.prefix);
		tunnels.push(tunnel);
	}
	return tunnels;
}

function normalizeTunnel(entry: unknown): TunnelConfig | undefined {
	if (!entry || typeof entry !== 'object') {
		console.warn('[remote-ws-tunnels] ignoring invalid tunnel entry (expected an object).');
		return undefined;
	}
	const record = entry as Record<string, unknown>;
	const prefix = typeof record.prefix === 'string' ? record.prefix.trim() : '';
	const address = typeof record.address === 'string' ? record.address.trim() : '';
	if (!prefix || !address) {
		console.warn('[remote-ws-tunnels] ignoring tunnel entry without prefix/address.');
		return undefined;
	}
	if (/[+@/?#\s]/.test(prefix)) {
		console.warn(`[remote-ws-tunnels] ignoring tunnel with invalid prefix '${prefix}'.`);
		return undefined;
	}
	return {
		prefix,
		address,
		token: typeof record.token === 'string' ? record.token : undefined,
		secure: record.secure === true,
	};
}

let cachedProductInfo: ProductInfo | undefined;

function readProductInfo(): ProductInfo {
	if (cachedProductInfo) {
		return cachedProductInfo;
	}
	const productPath = path.join(vscode.env.appRoot, 'product.json');
	let parsed: unknown;
	try {
		parsed = JSON.parse(fs.readFileSync(productPath, 'utf8')) as unknown;
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		throw new Error(`cannot read '${productPath}': ${message}`, { cause: err });
	}
	if (!parsed || typeof parsed !== 'object') {
		throw new Error(`invalid product.json at '${productPath}'`);
	}
	const record = parsed as Record<string, unknown>;
	const commit = typeof record.commit === 'string' ? record.commit : '';
	if (!commit) {
		throw new Error(`'commit' is missing from '${productPath}'`);
	}
	const quality = typeof record.quality === 'string' ? record.quality : 'stable';
	cachedProductInfo = { commit, quality };
	return cachedProductInfo;
}

function gatewayBaseUrl(tunnel: TunnelConfig): URL {
	const address = tunnel.address.trim();
	const raw = /^[a-z][a-z0-9+.-]*:\/\//i.test(address)
		? address
		: `${tunnel.secure ? 'https' : 'http'}://${address}`;
	const url = new URL(raw);
	if (url.protocol === 'ws:') {
		url.protocol = 'http:';
	} else if (url.protocol === 'wss:') {
		url.protocol = 'https:';
	} else if (url.protocol !== 'http:' && url.protocol !== 'https:') {
		throw new Error(`unsupported gateway protocol '${url.protocol}'`);
	}
	return url;
}

function prepareEndpoint(base: URL): URL {
	const copy = new URL(base.toString());
	if (!copy.pathname.endsWith('/')) {
		copy.pathname += '/';
	}
	return new URL('v1/sessions', copy);
}

function postJson(url: URL, headers: Record<string, string>, body: string, timeoutMs: number): Promise<JsonResponse> {
	return new Promise((resolve, reject) => {
		const transport = url.protocol === 'https:' ? https : http;
		const request = transport.request(url, {
			method: 'POST',
			headers: { ...headers, 'content-length': String(Buffer.byteLength(body)) },
			agent: false,
		}, (response) => {
			const chunks: Buffer[] = [];
			response.on('data', (chunk: Buffer) => {
				chunks.push(chunk);
			});
			response.on('end', () => {
				resolve({
					statusCode: response.statusCode ?? 0,
					body: Buffer.concat(chunks).toString('utf8'),
				});
			});
		});
		request.setTimeout(timeoutMs, () => {
			request.destroy(new Error(`gateway request timed out after ${timeoutMs}ms`));
		});
		request.on('error', reject);
		request.end(body);
	});
}

function targetFromAuthority(tunnel: TunnelConfig, authority: string): string {
	const prefix = `${tunnel.prefix}+`;
	if (!authority.startsWith(prefix)) {
		throw new Error(`authority '${authority}' must start with '${prefix}'`);
	}
	const encoded = authority.slice(prefix.length);
	if (!encoded) {
		throw new Error(`authority '${authority}' is missing a target after '+'`);
	}
	let target: string;
	try {
		target = decodeURIComponent(encoded);
	} catch {
		throw new Error(`authority '${authority}' contains an invalid encoded target`);
	}
	const trimmed = target.trim();
	if (!trimmed) {
		throw new Error(`authority '${authority}' has an empty target`);
	}
	return trimmed;
}

async function prepareSession(tunnel: TunnelConfig, authority: string): Promise<PreparedSession> {
	const endpoint = prepareEndpoint(gatewayBaseUrl(tunnel));
	const product = readProductInfo();
	const target = targetFromAuthority(tunnel, authority);
	const body = JSON.stringify({
		target,
		commit: product.commit,
		quality: product.quality,
		clientSessionId: CLIENT_SESSION_ID,
	});
	const headers: Record<string, string> = { 'content-type': 'application/json' };
	if (tunnel.token) {
		headers.authorization = `Bearer ${tunnel.token}`;
	}
	console.log(`[remote-ws-tunnels] preparing ${authority} via ${endpoint.toString()}`);
	const response = await postJson(endpoint, headers, body, PREPARE_TIMEOUT_MS);
	if (response.statusCode === 401) {
		void promptReloadForUnauthorized();
		throw new GatewayUnauthorizedError(`gateway returned HTTP 401: ${response.body.trim().slice(0, 300)}`);
	}
	if (response.statusCode < 200 || response.statusCode >= 300) {
		throw new Error(`gateway returned HTTP ${response.statusCode}: ${response.body.trim().slice(0, 300)}`);
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(response.body) as unknown;
	} catch {
		throw new Error('gateway returned invalid JSON');
	}
	if (!parsed || typeof parsed !== 'object') {
		throw new Error('gateway returned an invalid session');
	}
	const record = parsed as Record<string, unknown>;
	const wsUrl = typeof record.wsUrl === 'string' ? record.wsUrl : '';
	const connectionToken = typeof record.connectionToken === 'string' ? record.connectionToken : '';
	if (!wsUrl || !connectionToken) {
		throw new Error("gateway response is missing 'wsUrl' or 'connectionToken'");
	}
	unauthorizedPromptShown = false;
	return { wsUrl, connectionToken };
}

async function promptReloadForUnauthorized(): Promise<void> {
	if (unauthorizedPromptShown) {
		return;
	}
	unauthorizedPromptShown = true;
	try {
		const choice = await vscode.window.showWarningMessage(
			'Remote WS tunnel: the remote session is unauthorized, expired, or its server is no longer reachable. Reload the window to reconnect.',
			'Reload Window'
		);
		if (choice === 'Reload Window') {
			await vscode.commands.executeCommand('workbench.action.reloadWindow');
		}
	} catch (err) {
		console.error('[remote-ws-tunnels] failed to prompt for reload:', err);
	}
}

async function handleTunnelConnectionLost(session: PreparedSession): Promise<void> {
	const status = await checkSessionStatus(session.wsUrl);
	if (status === 401 || status === 410) {
		void promptReloadForUnauthorized();
	}
}

function checkSessionStatus(wsUrl: string): Promise<number | undefined> {
	let url: URL;
	try {
		url = new URL(wsUrl);
	} catch {
		return Promise.resolve(undefined);
	}
	url.protocol = url.protocol === 'wss:' ? 'https:' : 'http:';
	if (!url.pathname.endsWith('/status')) {
		url.pathname = `${url.pathname.replace(/\/+$/, '')}/status`;
	}
	return new Promise(resolve => {
		const transport = url.protocol === 'https:' ? https : http;
		const request = transport.get(url, { agent: false }, response => {
			response.resume();
			response.once('end', () => resolve(response.statusCode));
		});
		request.setTimeout(3000, () => request.destroy());
		request.once('error', () => resolve(undefined));
	});
}

function createResolver(tunnel: TunnelConfig): vscode.RemoteAuthorityResolver {
	return {
		async resolve(authority: string) {
			try {
				const session = await prepareSession(tunnel, authority);
				console.log(`[remote-ws-tunnels] tunnel ${authority} ready`);
				return new vscode.ManagedResolvedAuthority(
					() => Promise.resolve(new TunnelPipe(session.wsUrl, () => {
						void handleTunnelConnectionLost(session);
					})),
					session.connectionToken
				);
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				throw vscode.RemoteAuthorityResolverError.NotAvailable(
					`Remote WS tunnel '${tunnel.prefix}': ${message}`
				);
			}
		},
	};
}

interface ParsedRemoteInput {
	readonly prefix: string;
	readonly target: string;
	readonly path: string;
}

function parseRemoteInput(input: string): ParsedRemoteInput | undefined {
	let value = input.trim();
	if (/^vscode-remote:\/\//i.test(value)) {
		value = value.slice('vscode-remote://'.length);
	}

	const slash = value.indexOf('/');
	const authority = slash === -1 ? value : value.slice(0, slash);
	const rawPath = slash === -1 ? '/' : value.slice(slash);
	const plus = authority.indexOf('+');
	if (plus <= 0) {
		return undefined;
	}

	let prefix: string;
	let target: string;
	let remotePath: string;
	try {
		prefix = decodeURIComponent(authority.slice(0, plus));
		target = decodeURIComponent(authority.slice(plus + 1));
		remotePath = decodeURIComponent(rawPath);
	} catch {
		return undefined;
	}
	if (!prefix || !target.trim()) {
		return undefined;
	}
	if (!remotePath.startsWith('/')) {
		remotePath = `/${remotePath}`;
	}
	return { prefix, target: target.trim(), path: remotePath };
}

async function openRemoteFolder(tunnels: readonly TunnelConfig[], value?: string): Promise<void> {
	const input = typeof value === 'string' && value.trim()
		? value
		: await vscode.window.showInputBox({
			prompt: 'Enter prefix+target or vscode-remote://prefix+target[/path]',
			placeHolder: 'example+10.244.0.10',
			ignoreFocusOut: true,
		});
	if (!input) {
		return;
	}

	const parsed = parseRemoteInput(input);
	if (!parsed) {
		void vscode.window.showErrorMessage(
			'Enter <prefix>+<target> or vscode-remote://<prefix>+<target>[/path].'
		);
		return;
	}

	const tunnel = tunnels.find(candidate => candidate.prefix === parsed.prefix);
	if (!tunnel) {
		const available = tunnels.map(candidate => candidate.prefix).join(', ') || '(none)';
		void vscode.window.showErrorMessage(
			`Unknown prefix '${parsed.prefix}'. Configured prefixes: ${available}.`
		);
		return;
	}

	const uri = vscode.Uri.from({
		scheme: 'vscode-remote',
		authority: `${tunnel.prefix}+${parsed.target}`,
		path: parsed.path,
	});
	await vscode.commands.executeCommand('vscode.openFolder', uri, { forceNewWindow: true });
}

export function activate(context: vscode.ExtensionContext): void {
	const tunnels = readTunnels();
	for (const tunnel of tunnels) {
		context.subscriptions.push(
			vscode.workspace.registerRemoteAuthorityResolver(tunnel.prefix, createResolver(tunnel))
		);
	}
	context.subscriptions.push(
		vscode.commands.registerCommand(OPEN_COMMAND, (value?: unknown) => {
			return openRemoteFolder(tunnels, typeof value === 'string' ? value : undefined);
		})
	);
	const prefixes = tunnels.map(tunnel => tunnel.prefix).join(', ');
	console.log(`[remote-ws-tunnels] registered ${tunnels.length} resolver(s): ${prefixes || '(none)'}`);

	context.subscriptions.push(
		vscode.workspace.onDidChangeConfiguration((e) => {
			if (!e.affectsConfiguration(`${CONFIG_SECTION}.${CONFIG_KEY}`)) {
				return;
			}
			void vscode.window.showInformationMessage(
				'Remote WS Tunnels configuration changed. Reload the window for the new tunnels to take effect.',
				'Reload Window'
			).then((choice) => {
				if (choice === 'Reload Window') {
					void vscode.commands.executeCommand('workbench.action.reloadWindow');
				}
			});
		})
	);
}
