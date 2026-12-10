import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const requireFromHere = createRequire(import.meta.url);
const { attachHeartbeat, WS_HEARTBEAT_INTERVAL_MS } = requireFromHere(
	path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../out/heartbeat.js'),
);

class FakeWebSocket extends EventEmitter {
	constructor() {
		super();
		this.readyState = 1;
		this.pings = 0;
		this.terminated = false;
	}

	ping() {
		this.pings += 1;
	}

	terminate() {
		this.terminated = true;
		this.readyState = 3;
	}
}

function delay(ms) {
	return new Promise(resolve => setTimeout(resolve, ms));
}

try {
	assert.equal(WS_HEARTBEAT_INTERVAL_MS, 30_000);

	const dead = new FakeWebSocket();
	const deadCleanup = attachHeartbeat(dead, 30);
	await delay(40);
	assert.equal(dead.pings, 1, 'the first tick must send a ping');
	assert.equal(dead.terminated, false);
	await delay(40);
	assert.equal(dead.terminated, true, 'a missing pong must terminate the tunnel');
	deadCleanup();

	const alive = new FakeWebSocket();
	const aliveCleanup = attachHeartbeat(alive, 30);
	await delay(40);
	assert.equal(alive.pings, 1);
	alive.emit('pong');
	await delay(40);
	assert.equal(alive.terminated, false, 'a pong must keep the tunnel alive');
	const pingsAfterPong = alive.pings;
	aliveCleanup();
	await delay(40);
	assert.equal(alive.pings, pingsAfterPong, 'cleanup must stop the heartbeat timer');

	const closed = new FakeWebSocket();
	const closedCleanup = attachHeartbeat(closed, 30);
	await delay(40);
	const pingsBeforeClose = closed.pings;
	closed.emit('close');
	await delay(40);
	assert.equal(closed.pings, pingsBeforeClose, 'a close event must stop the timer');
	assert.equal(closed.terminated, false);
	closedCleanup();

	const notOpen = new FakeWebSocket();
	notOpen.readyState = 2;
	const notOpenCleanup = attachHeartbeat(notOpen, 30);
	await delay(40);
	assert.equal(notOpen.terminated, true, 'a non-open socket must be terminated');
	assert.equal(notOpen.pings, 0);
	notOpenCleanup();

	console.log('websocket heartbeat test passed');
} catch (error) {
	console.error(error);
	process.exitCode = 1;
}
