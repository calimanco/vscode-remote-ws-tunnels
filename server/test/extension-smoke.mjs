import assert from 'node:assert/strict';
import fs from 'node:fs';
import Module from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const gatewayBase = process.env.GATEWAY_URL ?? 'http://localhost:18080';
const userToken = process.env.GATEWAY_TOKEN ?? 'dev-token';
const target = process.env.TARGET ?? 'rwt-target';

const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rwt-extension-'));
fs.writeFileSync(
	path.join(profileDir, 'product.json'),
	JSON.stringify({ commit: 'smoke-commit', quality: 'stable' }),
);

const registered = new Map();
const tunnels = [{
	prefix: 'example',
	address: gatewayBase,
	token: userToken,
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
		sessionId: 'extension-smoke-session',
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
		async showInformationMessage() {
			return undefined;
		},
	},
	commands: {
		async executeCommand() { },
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

const requireFromHere = createRequire(import.meta.url);
const extensionPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../extension/out/main.js');
const extension = requireFromHere(extensionPath);

async function main() {
	extension.activate({ subscriptions: [] });
	const resolver = registered.get('example');
	assert.ok(resolver, 'resolver was not registered');

	const resolved = await resolver.resolve(`example+${target}`);
	assert.ok(resolved instanceof ManagedResolvedAuthority);
	assert.ok(resolved.connectionToken, 'connectionToken must be returned');

	const pipe = await resolved.makeConnection();
	try {
		const echoed = await receiveEcho(pipe, Buffer.from('hello from extension'));
		assert.equal(echoed.toString(), 'hello from extension');
		console.log('extension smoke test passed');
	} finally {
		pipe.end();
	}
}

function receiveEcho(pipe, payload) {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error('timed out waiting for echo')), 10000);
		pipe.onDidReceiveMessage(data => {
			clearTimeout(timer);
			resolve(Buffer.from(data));
		});
		pipe.onDidClose(err => {
			if (err) {
				clearTimeout(timer);
				reject(err);
			}
		});
		pipe.send(payload);
	});
}

main().then(() => {
	process.exit(0);
}, error => {
	console.error(error);
	process.exit(1);
});
