import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import Module from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rwt-extension-authz-'));
fs.writeFileSync(
	path.join(profileDir, 'product.json'),
	JSON.stringify({ commit: 'smoke-commit', quality: 'stable' }),
);

const server = http.createServer((req, res) => {
	req.resume();
	res.writeHead(401, { 'content-type': 'application/json' });
	res.end(JSON.stringify({ error: 'session expired' }));
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const gatewayBase = `http://127.0.0.1:${server.address().port}`;

const prompts = [];
const commands = [];
const registered = new Map();
const tunnels = [{
	prefix: 'example',
	address: gatewayBase,
	token: 'expired-token',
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
		sessionId: 'extension-authz-prompt-session',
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

	await assert.rejects(() => resolver.resolve('example+demo'), /HTTP 401/);
	await new Promise(resolve => setTimeout(resolve, 20));

	assert.equal(prompts.length, 1, '401 should show one reload prompt');
	assert.match(prompts[0].message, /unauthorized, expired, or its server is no longer reachable/);
	assert.deepEqual(prompts[0].actions, ['Reload Window']);
	assert.deepEqual(commands, ['workbench.action.reloadWindow']);

	await assert.rejects(() => resolver.resolve('example+demo'), /HTTP 401/);
	await new Promise(resolve => setTimeout(resolve, 20));
	assert.equal(prompts.length, 1, 'the prompt must not repeat for the same failure');

	console.log('extension 401 prompt test passed');
} finally {
	Module._load = originalLoad;
	server.close();
}
