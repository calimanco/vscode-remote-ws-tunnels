import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const requireFromHere = createRequire(import.meta.url);
const {
	AllowAllAuthorizer,
	AuthorizationError,
	DEFAULT_SUBJECT,
	HttpAuthorizer,
	describeTarget,
} = requireFromHere(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../out/authz.js'));

const authorizationRequest = {
	token: 'user-token',
	target: 'pod-a',
	action: 'session.create',
	driver: 'kubernetes',
	address: '10.244.0.10',
	uri: 'kubernetes://default/pod-uid/container-a',
	resource: { namespace: 'default', pod: 'pod-a' },
};

let lastRequest;

const server = http.createServer(async (req, res) => {
	const body = await readBody(req);
	lastRequest = { url: req.url, headers: req.headers, body: JSON.parse(body) };

	if (req.url === '/deny') {
		send(res, 200, { allow: false, reason: 'not a member' });
		return;
	}
	if (req.url === '/missing-subject') {
		send(res, 200, { allow: true });
		return;
	}
	if (req.url === '/bad-subject') {
		send(res, 200, { allow: true, subject: 123 });
		return;
	}
	if (req.url === '/error') {
		res.writeHead(500);
		res.end('boom');
		return;
	}
	if (req.url === '/slow') {
		await delay(200);
		send(res, 200, { allow: true, subject: 'user:slow' });
		return;
	}
	send(res, 200, { allow: true, subject: 'user:alice', ttlSeconds: 60, reason: 'ok' });
});

await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;

try {
	const allowAll = new AllowAllAuthorizer();
	assert.deepEqual(await allowAll.authorize(authorizationRequest), { allow: true, subject: DEFAULT_SUBJECT });

	assert.equal(describeTarget({ uri: 'test://x', name: 'x', address: '127.0.0.1', exec: async () => ({}) }), null);
	assert.deepEqual(
		describeTarget({
			uri: 'test://x',
			name: 'x',
			address: '127.0.0.1',
			exec: async () => ({}),
			describe: () => ({ image: 'example:latest', labels: { team: 'a' } }),
		}),
		{ image: 'example:latest', labels: { team: 'a' } },
	);
	assert.equal(
		describeTarget({
			uri: 'test://x',
			name: 'x',
			address: '127.0.0.1',
			exec: async () => ({}),
			describe: () => null,
		}),
		null,
	);

	const circular = { uri: 'test://x', name: 'x', address: '127.0.0.1', exec: async () => ({}) };
	circular.describe = () => {
		const value = {};
		value.self = value;
		return value;
	};
	assert.throws(() => describeTarget(circular), isAuthzError(503));

	const oversized = {
		uri: 'test://x',
		name: 'x',
		address: '127.0.0.1',
		exec: async () => ({}),
		describe: () => ({ payload: 'x'.repeat(17 * 1024) }),
	};
	assert.throws(() => describeTarget(oversized), isAuthzError(503));

	const authorizer = new HttpAuthorizer(new URL(`${base}/allow`), 'gateway-secret', 1000);
	const allowed = await authorizer.authorize(authorizationRequest);
	assert.deepEqual(allowed, { allow: true, subject: 'user:alice', ttlSeconds: 60, reason: 'ok' });
	assert.equal(lastRequest.headers.authorization, 'Bearer gateway-secret');
	assert.equal(lastRequest.headers['content-type'], 'application/json');
	assert.equal(lastRequest.body.token, 'user-token');
	assert.equal(lastRequest.body.target, 'pod-a');
	assert.equal(lastRequest.body.action, 'session.create');
	assert.equal(lastRequest.body.driver, 'kubernetes');
	assert.equal(lastRequest.body.address, '10.244.0.10');
	assert.equal(lastRequest.body.uri, 'kubernetes://default/pod-uid/container-a');
	assert.deepEqual(lastRequest.body.resource, { namespace: 'default', pod: 'pod-a' });
	assert.equal('commit' in lastRequest.body, false);
	assert.equal('quality' in lastRequest.body, false);
	assert.equal('clientSessionId' in lastRequest.body, false);

	const denied = await new HttpAuthorizer(new URL(`${base}/deny`), undefined, 1000).authorize(authorizationRequest);
	assert.deepEqual(denied, { allow: false, reason: 'not a member' });
	assert.equal(lastRequest.headers.authorization, undefined);

	const missingSubject = await new HttpAuthorizer(new URL(`${base}/missing-subject`), undefined, 1000).authorize(authorizationRequest);
	assert.equal(missingSubject.allow, true);
	assert.equal(missingSubject.subject, undefined);
	await assert.rejects(
		() => new HttpAuthorizer(new URL(`${base}/bad-subject`), undefined, 1000).authorize(authorizationRequest),
		isAuthzError(503),
	);
	await assert.rejects(
		() => new HttpAuthorizer(new URL(`${base}/error`), undefined, 1000).authorize(authorizationRequest),
		isAuthzError(503),
	);
	await assert.rejects(
		() => new HttpAuthorizer(new URL(`${base}/slow`), undefined, 20).authorize(authorizationRequest),
		isAuthzError(503),
	);

	console.log('authorizer test passed');
} finally {
	server.closeAllConnections();
	server.close();
}

function send(res, status, body) {
	const json = JSON.stringify(body);
	res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(json) });
	res.end(json);
}

function readBody(req) {
	return new Promise(resolve => {
		const chunks = [];
		req.on('data', chunk => chunks.push(chunk));
		req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
	});
}

function delay(ms) {
	return new Promise(resolve => setTimeout(resolve, ms));
}

function isAuthzError(statusCode) {
	return error => error instanceof AuthorizationError && error.statusCode === statusCode;
}
