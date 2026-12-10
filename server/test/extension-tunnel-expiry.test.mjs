import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import Module from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';

const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rwt-extension-expiry-'));
fs.writeFileSync(
	path.join(profileDir, 'product.json'),
	JSON.stringify({ commit: 'smoke-commit', quality: 'stable' }),
);

const serverSockets = [];
let statusCode = 401;
const wss = new WebSocketServer({ noServer: true });
const server = http.createServer(async (req, res) => {
	if (req.method === 'POST' && req.url === '/v1/sessions') {
		let body = '';
		for await (const chunk of req) {
			body += chunk;
		}
		const request = JSON.parse(body);
		assert.equal(request.target, 'demo', 'the authority host must be sent as target');
		const port = server.address().port;
		const json = JSON.stringify({
			wsUrl: `ws://127.0.0.1:${port}/tunnel/test-session?token=ws-token`,
			connectionToken: 'connection-token',
		});
		res.writeHead(201, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(json) });
		res.end(json);
		return;
	}
	if (req.method === 'GET' && req.url?.startsWith('/tunnel/test-session/status')) {
		res.writeHead(statusCode, { 'content-type': 'application/json' });
		res.end(JSON.stringify({ error: statusCode === 410 ? 'target unreachable' : 'unauthorized' }));
		return;
	}
	res.writeHead(404);
	res.end();
});
server.on('upgrade', (req, socket, head) => {
	wss.handleUpgrade(req, socket, head, ws => {
		serverSockets.push(ws);
	});
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));

const prompts = [];
const commands = [];
const registered = new Map();
const tunnels = [{
	prefix: 'example',
	address: `http://127.0.0.1:${server.address().port}`,
	token: 'user-token',
	secure: false,
}];

class ManagedResolvedAuthority {
	constructor(makeConnection, connectionToken) {
		this.makeConnection = makeConnection;
		this.connectionToken = connectionToken;
	}
}

class RemoteAuthorityResolverError extends Error {
	static NotAvailable(message) {
		return new RemoteAuthorityResolverError(message);
	}
}

const fakeVscode = {
	env: {
		appRoot: profileDir,
		sessionId: 'extension-expiry-session',
	},
	workspace: {
		getConfiguration() {
			return {
				get(key, defaultValue) {
					return key === 'tunnels' ? tunnels : defaultValue;
				},
			};
		},
		registerRemoteAuthorityResolver(prefix, resolver) {
			registered.set(prefix, resolver);
			return { dispose() { } };
		},
		onDidChangeConfiguration() {
			return { dispose() { } };
		},
	},
	window: {
		async showWarningMessage(message, ...actions) {
			prompts.push({ message, actions });
			return 'Reload Window';
		},
		async showInformationMessage() {
			return undefined;
		},
	},
	commands: {
		async executeCommand(command) {
			commands.push(command);
		},
		registerCommand() {
			return { dispose() { } };
		},
	},
	ManagedResolvedAuthority,
	RemoteAuthorityResolverError,
};

const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
	if (request === 'vscode') {
		return fakeVscode;
	}
	return originalLoad.call(this, request, parent, isMain);
};

try {
	const requireFromHere = createRequire(import.meta.url);
	const extensionPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../extension/out/main.js');
	const extension = requireFromHere(extensionPath);
	extension.activate({ subscriptions: [] });

	const resolver = registered.get('example');
	assert.ok(resolver, 'resolver was not registered');
	const resolved = await resolver.resolve('example+demo');

	const clientClosed = await resolved.makeConnection();
	clientClosed.end();
	await new Promise(resolve => setTimeout(resolve, 50));
	assert.equal(prompts.length, 0, 'client-initiated close must not prompt');

	const serverClosed = await resolved.makeConnection();
	void serverClosed;
	await new Promise(resolve => setTimeout(resolve, 50));
	assert.ok(serverSockets.length > 0, 'expected a server-side websocket');
	serverSockets[serverSockets.length - 1].close(1000, 'server closed');
	await new Promise(resolve => setTimeout(resolve, 150));

	assert.equal(prompts.length, 1, 'a server close with 401 status should prompt');
	assert.deepEqual(prompts[0].actions, ['Reload Window']);
	assert.deepEqual(commands, ['workbench.action.reloadWindow']);

	statusCode = 410;
	const resolvedGone = await resolver.resolve('example+demo');
	const serverGone = await resolvedGone.makeConnection();
	void serverGone;
	await new Promise(resolve => setTimeout(resolve, 50));
	serverSockets[serverSockets.length - 1].close(1000, 'server closed');
	await new Promise(resolve => setTimeout(resolve, 150));

	assert.equal(prompts.length, 2, 'a server close with 410 status should prompt');
	assert.deepEqual(prompts[1].actions, ['Reload Window']);
	assert.deepEqual(commands, ['workbench.action.reloadWindow', 'workbench.action.reloadWindow']);

	console.log('extension tunnel expiry/gone prompt test passed');
} finally {
	Module._load = originalLoad;
	for (const socket of serverSockets) {
		socket.terminate();
	}
	wss.close();
	server.close();
}

process.exit(0);
