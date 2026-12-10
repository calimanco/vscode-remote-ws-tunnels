import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import WebSocket from 'ws';

const baseUrl = process.env.GATEWAY_URL ?? 'http://localhost:18080';
const userToken = process.env.GATEWAY_TOKEN ?? 'dev-token';
const target = process.env.TARGET ?? 'rwt-target';

async function main() {
	await waitForGateway();

	const first = await createSession('smoke-a');
	const reused = await createSession('smoke-b');
	assert.equal(reused.wsUrl, first.wsUrl, 'same target/commit/quality/subject must reuse the session');
	assert.equal(reused.connectionToken, first.connectionToken, 'a reused session shares the server connection token');

	await echoSession(first.wsUrl);
	await echoSession(reused.wsUrl);
	assert.equal(await checkStatus(first.wsUrl), 200, 'a live target must report healthy');

	console.log(`smoke test passed: ${redact(first.wsUrl)}`);
}

async function checkStatus(wsUrl) {
	const url = new URL(wsUrl);
	url.protocol = url.protocol === 'wss:' ? 'https:' : 'http:';
	url.pathname = `${url.pathname.replace(/\/+$/, '')}/status`;
	return (await fetch(url)).status;
}

async function waitForGateway() {
	for (let attempt = 0; attempt < 60; attempt++) {
		try {
			const response = await fetch(`${baseUrl}/health`);
			if (response.ok) {
				return;
			}
		} catch {
			// gateway is still starting
		}
		await delay(500);
	}
	throw new Error(`gateway did not become healthy at ${baseUrl}`);
}

async function createSession(clientSessionId) {
	const response = await fetch(`${baseUrl}/v1/sessions`, {
		method: 'POST',
		headers: {
			'content-type': 'application/json',
			authorization: `Bearer ${userToken}`,
		},
		body: JSON.stringify({ target, commit: 'smoke-commit', quality: 'stable', clientSessionId }),
	});
	const body = await response.json();
	assert.equal(response.status, 201, JSON.stringify(body));
	assert.equal(typeof body.wsUrl, 'string');
	assert.equal(typeof body.connectionToken, 'string');
	return body;
}

async function echoSession(wsUrl) {
	const ws = await open(wsUrl);
	try {
		const hello = Buffer.from('hello gateway');
		assert.deepEqual(await echo(ws, hello), hello);

		const payload = randomBytes(256 * 1024);
		assert.deepEqual(await echo(ws, payload), payload);
	} finally {
		await close(ws);
	}
}

function open(url) {
	return new Promise((resolve, reject) => {
		const ws = new WebSocket(url);
		ws.binaryType = 'nodebuffer';
		ws.once('open', () => resolve(ws));
		ws.once('error', reject);
	});
}

function echo(ws, payload) {
	return new Promise((resolve, reject) => {
		const chunks = [];
		let received = 0;

		const onMessage = data => {
			const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data);
			chunks.push(chunk);
			received += chunk.length;
			if (received >= payload.length) {
				ws.off('message', onMessage);
				ws.off('error', onError);
				resolve(Buffer.concat(chunks).subarray(0, payload.length));
			}
		};
		const onError = error => {
			ws.off('message', onMessage);
			reject(error);
		};

		ws.on('message', onMessage);
		ws.once('error', onError);
		ws.send(payload);
	});
}

function close(ws) {
	if (ws.readyState === WebSocket.CLOSED) {
		return Promise.resolve();
	}
	return new Promise(resolve => {
		ws.once('close', resolve);
		ws.close(1000, 'done');
	});
}

function redact(url) {
	return url.replace(/token=[^&]+/, 'token=***');
}

function delay(ms) {
	return new Promise(resolve => setTimeout(resolve, ms));
}

main().catch(error => {
	console.error(error);
	process.exitCode = 1;
});
