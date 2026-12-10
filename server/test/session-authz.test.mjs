import assert from 'node:assert/strict';
import net from 'node:net';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const requireFromHere = createRequire(import.meta.url);
const { SessionManager } = requireFromHere(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../out/sessions.js'));
const { AuthorizationError, DEFAULT_SUBJECT } = requireFromHere(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../out/authz.js'));

const config = {
	targetPort: 33901,
	prepareCommand: 'true',
	readyTimeoutMs: 2_000,
	sessionTtlSeconds: 3600,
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
	assert.equal(typeof first.expiresAt, 'number', 'sessionTtlSeconds must backstop sessions without an authz TTL');
	assert.equal(manager.hasActiveConnections(first), false);
	manager.acquire(first);
	assert.equal(manager.hasActiveConnections(first), true);
	manager.release(first);
	assert.equal(manager.hasActiveConnections(first), false);
	assert.equal(await manager.isReachable(first, 1), true, 'an open target port must be reachable');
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

	const reused = await manager.prepare({ ...request, clientSessionId: 'client-b' }, 'user-token');
	assert.equal(reused.id, first.id, 'same subject must reuse the session across clients');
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

	decision = { allow: true, subject: 'user:active', ttlSeconds: 0.05 };
	const active = await manager.prepare({ ...request, clientSessionId: 'client-active' }, 'user-token');
	manager.acquire(active);
	await new Promise(resolve => setTimeout(resolve, 80));
	assert.equal(manager.get(active.id)?.id, active.id, 'expired sessions with active tunnels must remain usable');
	const activeReused = await manager.prepare({ ...request, clientSessionId: 'client-active-2' }, 'user-token');
	assert.equal(activeReused.id, active.id, 'active sessions must be reused while a tunnel is open');
	manager.release(active);
	assert.equal(manager.get(active.id), undefined, 'expired sessions must be rejected once idle');
	const activeRenewed = await manager.prepare({ ...request, clientSessionId: 'client-active-3' }, 'user-token');
	assert.notEqual(activeRenewed.id, active.id, 'idle expired sessions must be re-prepared');

	decision = { allow: true };
	const publicSession = await manager.prepare({ ...request, clientSessionId: 'client-public' }, 'user-token');
	assert.equal(publicSession.subject, DEFAULT_SUBJECT, 'a missing subject must default to public');
	assert.notEqual(publicSession.id, first.id, 'public is a different subject from user:alice');

	const publicReused = await manager.prepare({ ...request, clientSessionId: 'client-public-2' }, 'user-token');
	assert.equal(publicReused.id, publicSession.id, 'the public subject must be reusable across clients');

	const closed = net.createServer();
	await new Promise(resolve => closed.listen(0, '127.0.0.1', resolve));
	const closedPort = closed.address().port;
	await new Promise(resolve => closed.close(resolve));
	assert.equal(
		await manager.isReachable({ host: '127.0.0.1', port: closedPort }, 1),
		false,
		'a closed target port must be reported unreachable',
	);

	console.log('session authz test passed');
} finally {
	manager.close();
	for (const server of servers) {
		server.close();
	}
}
