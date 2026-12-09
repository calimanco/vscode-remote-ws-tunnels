import assert from 'node:assert/strict';
import fs from 'node:fs';
import Module from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rwt-extension-command-'));
fs.writeFileSync(
	path.join(profileDir, 'product.json'),
	JSON.stringify({ commit: 'smoke-commit', quality: 'stable' }),
);

const commandHandlers = new Map();
const executed = [];
const errors = [];
const registered = new Map();
const tunnels = [{
	prefix: 'example',
	address: 'http://127.0.0.1:1',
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
		sessionId: 'extension-command-session',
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
		async showInputBox() {
			return undefined;
		},
		async showErrorMessage(message) {
			errors.push(message);
		},
		async showInformationMessage() {
			return undefined;
		},
		async showWarningMessage() {
			return undefined;
		},
	},
	commands: {
		registerCommand(command, handler) {
			commandHandlers.set(command, handler);
			return { dispose() { } };
		},
		async executeCommand(command, ...args) {
			executed.push({ command, args });
		},
	},
	Uri: {
		from(parts) {
			return { scheme: parts.scheme, authority: parts.authority, path: parts.path };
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

	const run = commandHandlers.get('remoteWsTunnels.open');
	assert.ok(run, 'open command was not registered');

	await run('unknown+target');
	assert.match(errors[0] ?? '', /Unknown prefix/);
	assert.equal(executed.length, 0, 'unknown prefix must not open a remote window');

	await run('example+10.244.0.10/workspace');
	assert.equal(errors.length, 1);
	assert.equal(executed.length, 1);
	assert.equal(executed[0].command, 'vscode.openFolder');
	assert.deepEqual(executed[0].args[0], {
		scheme: 'vscode-remote',
		authority: 'example+10.244.0.10',
		path: '/workspace',
	});
	assert.deepEqual(executed[0].args[1], { forceNewWindow: true });

	await run('vscode-remote://example+pod-a');
	assert.equal(executed.length, 2);
	assert.deepEqual(executed[1].args[0], {
		scheme: 'vscode-remote',
		authority: 'example+pod-a',
		path: '/',
	});

	await run('example');
	assert.match(errors[1] ?? '', /Enter <prefix>\+<target>/);
	assert.equal(executed.length, 2);

	console.log('extension open command test passed');
} finally {
	Module._load = originalLoad;
}
