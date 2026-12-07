import assert from 'node:assert/strict';
import net from 'node:net';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const requireFromHere = createRequire(import.meta.url);
const { SessionManager } = requireFromHere(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../out/sessions.js'));
const { AuthorizationError } = requireFromHere(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../out/authz.js'));

const config = {
	targetPort: 33901,
	prepareCommand: 'true',
	readyTimeoutMs: 2_000,
};

const servers = [];
let execCount = 0;

const container = {
	uri: 'test://scope/pod-uid/container-a',
	name: 'test/pod-a',
	address: '127.0.0.1',
	describe: () => ({
		namespace: 'test',
		pod: 'pod-a',
		image: 'example:latest',
		labels: { team: 'a' },
	}),
	async exec(command, options = {}) {
		execCount += 1;
		const port = Number(options.env?.PORT);
		const server = net.createServer(socket => socket.pipe(socket));
		await new Promise((resolve, reject) => {
			server.once('error', reject);
			server.listen(port, '127.0.0.1', resolve);
		});
		servers.push(server);
		return { exitCode: 0, stdout: '', stderr: '' };
	},
};

let targetGone = false;

const driver = {
	kind: 'test',
	async resolve() {
		return container;
	},
	async connect(uri) {
		if (targetGone) {
			throw new Error('target gone');
		}
		return { uri, address: '127.0.0.1' };
	},
};

let decision = { allow: true, subject: 'user:alice' };
const authorizationRequests = [];
const authorizer = {
	async authorize(request) {
		authorizationRequests.push(request);
		return decision;
	},
};

const manager = new SessionManager(driver, config, {}, authorizer, () => { });

const request = {
	target: 'pod-a',
	commit: 'commit-1',
	quality: 'stable',
	clientSessionId: 'client-a',
};

try {
	const first = await manager.prepare(request, 'user-token');
	assert.equal(first.subject, 'user:alice');
	assert.equal(first.uri, container.uri);
	assert.equal(authorizationRequests.length, 1);
	assert.deepEqual(authorizationRequests[0], {
		token: 'user-token',
		target: 'pod-a',
		action: 'session.create',
		driver: 'test',
		address: '127.0.0.1',
		uri: container.uri,
		resource: {
			namespace: 'test',
			pod: 'pod-a',
			image: 'example:latest',
			labels: { team: 'a' },
		},
	});
	assert.equal('commit' in authorizationRequests[0], false);
	assert.equal('quality' in authorizationRequests[0], false);
	assert.equal('clientSessionId' in authorizationRequests[0], false);

	const reused = await manager.prepare(request, 'user-token');
	assert.equal(reused.id, first.id, 'same client and subject must reuse the session');
	assert.equal(authorizationRequests.length, 2, 'reuse must still authorize');

	const alias = await manager.prepare({ ...request, target: 'pod-alias' }, 'user-token');
	assert.equal(alias.id, first.id, 'target aliases resolving to the same uri must reuse');

	const endpoint = await manager.connect(first);
	assert.deepEqual(endpoint, { uri: container.uri, address: '127.0.0.1' });
	targetGone = true;
	await assert.rejects(() => manager.connect(first), /target gone/);
	targetGone = false;

	decision = { allow: true, subject: 'user:bob' };
	const replaced = await manager.prepare(request, 'user-token');
	assert.notEqual(replaced.id, first.id, 'different subject must not take over the session');
	assert.equal(replaced.subject, 'user:bob');
	assert.equal(manager.get(first.id)?.subject, 'user:alice', 'the original subject keeps its session');

	decision = { allow: false, reason: 'not a member' };
	const beforeDenied = execCount;
	await assert.rejects(
		() => manager.prepare({ ...request, clientSessionId: 'client-denied' }, 'user-token'),
		error => error instanceof AuthorizationError && error.statusCode === 403,
	);
	assert.equal(execCount, beforeDenied, 'a denied request must not touch the target');

	decision = { allow: true, subject: 'user:ttl', ttlSeconds: 0.05 };
	const expiring = await manager.prepare({ ...request, clientSessionId: 'client-ttl' }, 'user-token');
	assert.equal(manager.get(expiring.id)?.id, expiring.id);
	await new Promise(resolve => setTimeout(resolve, 80));
	assert.equal(manager.get(expiring.id), undefined, 'expired sessions must not be reused');

	const renewed = await manager.prepare({ ...request, clientSessionId: 'client-ttl' }, 'user-token');
	assert.notEqual(renewed.id, expiring.id, 'expired sessions must be re-prepared');

	console.log('session authz test passed');
} finally {
	for (const server of servers) {
		server.close();
	}
}
