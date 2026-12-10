import assert from 'node:assert/strict';
import net from 'node:net';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const requireFromHere = createRequire(import.meta.url);
const { SessionManager } = requireFromHere(
	path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../out/sessions.js'),
);

const controlServer = net.createServer(socket => socket.pipe(socket));
await new Promise(resolve => controlServer.listen(0, '127.0.0.1', resolve));
const controlPort = controlServer.address().port;

const container = {
	uri: 'test://scope/pod-uid/container-a',
	name: 'test/pod-a',
	address: '127.0.0.1',
	describe: () => ({ namespace: 'test', pod: 'pod-a' }),
	async exec() {
		throw new Error('container exec should not be called by the fake installer');
	},
};

const control = {
	version: 1,
	commit: 'commit-1',
	quality: 'stable',
	subject: 'public',
	uri: container.uri,
	sessionId: 'server-session',
	port: controlPort,
	token: 'SERVER-TOKEN',
	pid: 4321,
	startedAt: new Date().toISOString(),
};

let controlAvailable = true;
let stopped = false;
let stoppedInfo;
let startedOptions;
const installer = {
	controlFile: () => 'control.json',
	async loadControl() {
		return controlAvailable ? control : undefined;
	},
	async isPidAlive(_container, pid) {
		return pid === control.pid;
	},
	async ensureServer(_container, options) {
		startedOptions = options;
		controlAvailable = false;
		return { port: controlPort + 1, pid: 999 };
	},
	async stopServer(_container, controlFile, pid) {
		stopped = true;
		stoppedInfo = { controlFile, pid };
		controlAvailable = false;
	},
};

const driver = {
	kind: 'test',
	async resolve() {
		return container;
	},
	async connect(uri) {
		return { uri, address: '127.0.0.1' };
	},
};

const authorizer = {
	async authorize() {
		return { allow: true, subject: 'public', ttlSeconds: 0.05 };
	},
};

const config = {
	targetPort: 34001,
	dynamicPort: { start: 34000, end: 34099 },
	sessionTtlSeconds: 3600,
	reconnectionGraceTimeSeconds: 120,
	readyTimeoutMs: 2000,
};

const manager = new SessionManager(driver, config, installer, authorizer, () => { });
const request = {
	target: 'pod-a',
	commit: 'commit-1',
	quality: 'stable',
	clientSessionId: 'client-1',
};

try {
	const first = await manager.prepare(request, 'user-token');
	assert.equal(first.id, control.sessionId, 'an existing control file must be adopted');
	assert.equal(first.port, control.port);
	assert.equal(first.connectionToken, control.token);
	assert.equal(first.pid, control.pid);
	assert.equal(first.controlFile, 'control.json');
	assert.equal(startedOptions, undefined, 'adoption must not start a new server');
	assert.equal(stopped, false);

	await new Promise(resolve => setTimeout(resolve, 80));
	assert.equal(manager.get(first.id), undefined, 'the adopted session must expire');

	const second = await manager.prepare(request, 'user-token');
	assert.equal(stopped, true, 'expiry must stop the old server');
	assert.deepEqual(stoppedInfo, { controlFile: 'control.json', pid: control.pid });
	assert.notEqual(second.id, control.sessionId, 'a new server session must be started');
	assert.equal(second.port, controlPort + 1);
	assert.equal(second.pid, 999);
	assert.equal(startedOptions.subject, 'public');
	assert.equal(startedOptions.uri, container.uri);
	assert.equal(startedOptions.controlFile, 'control.json');
	assert.equal(startedOptions.portStart, 34000);
	assert.equal(startedOptions.portEnd, 34099);
	assert.equal(startedOptions.reconnectionGraceTimeSeconds, 120);

	console.log('session control file test passed');
} finally {
	manager.close();
	controlServer.close();
}
