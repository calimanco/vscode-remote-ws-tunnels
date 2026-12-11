import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const gatewayEntry = process.env.RWT_GATEWAY_ENTRY
	? path.resolve(repoRoot, process.env.RWT_GATEWAY_ENTRY)
	: path.join(repoRoot, 'server/out/index.js');

function delay(ms) {
	return new Promise(resolve => setTimeout(resolve, ms));
}

function getFreePort() {
	return new Promise((resolve, reject) => {
		const server = net.createServer();
		server.once('error', reject);
		server.listen(0, '127.0.0.1', () => {
			const { port } = server.address();
			server.close(() => resolve(port));
		});
	});
}

function sendRaw(port, payload) {
	return new Promise((resolve, reject) => {
		const socket = net.createConnection({ host: '127.0.0.1', port });
		let data = '';
		const timer = setTimeout(() => {
			socket.destroy();
			reject(new Error('timed out waiting for the gateway response'));
		}, 5000);
		socket.on('connect', () => socket.write(payload));
		socket.on('data', chunk => {
			data += chunk.toString('latin1');
		});
		socket.on('error', error => {
			clearTimeout(timer);
			if (data) {
				resolve(data);
			} else {
				reject(error);
			}
		});
		socket.on('close', () => {
			clearTimeout(timer);
			resolve(data);
		});
	});
}

async function waitForHealth(port, child, readLogs) {
	const deadline = Date.now() + 10_000;
	while (Date.now() < deadline) {
		if (child.exitCode !== null || child.signalCode !== null) {
			throw new Error(`gateway exited during startup\n${readLogs()}`);
		}
		try {
			const response = await fetch(`http://127.0.0.1:${port}/health`);
			if (response.ok) {
				return;
			}
		} catch {
			// not listening yet
		}
		await delay(100);
	}
	throw new Error(`gateway did not become healthy\n${readLogs()}`);
}

function statusLine(response) {
	return response.split('\r\n')[0];
}

async function main() {
	const port = await getFreePort();
	const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rwt-upgrade-'));
	const configPath = path.join(tempDir, 'gateway.config.mjs');
	// The driver bundle sits next to the gateway entry, whether this runs the
	// compiled entry (drivers/docker.js) or the bundle (drivers/docker.cjs).
	const driverEntry = path.join(
		path.dirname(gatewayEntry),
		'drivers',
		path.extname(gatewayEntry) === '.cjs' ? 'docker.cjs' : 'docker.js',
	);
	await fs.writeFile(configPath, `export default {
	driver: { kind: ${JSON.stringify(driverEntry)}, socket: ${JSON.stringify(path.join(tempDir, 'docker.sock'))} },
	host: '127.0.0.1',
	port: ${port},
	targetPort: 34901,
};
`);

	let logs = '';
	const child = spawn(process.execPath, [gatewayEntry, '--config', configPath], {
		cwd: repoRoot,
		stdio: ['ignore', 'pipe', 'pipe'],
	});
	child.stdout.on('data', chunk => {
		logs += chunk;
	});
	child.stderr.on('data', chunk => {
		logs += chunk;
	});
	child.on('error', error => {
		logs += `spawn error: ${error.message}\n`;
	});
	const readLogs = () => logs;

	try {
		await waitForHealth(port, child, readLogs);

		// Each of these used to throw inside handleUpgrade(); because the
		// handler was called with `void`, the rejection terminated the process.
		const cases = [
			{
				name: 'invalid port in Host',
				request: 'GET /tunnel/x HTTP/1.1\r\nHost: 127.0.0.1:99999\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n',
			},
			{
				name: 'unterminated IPv6 Host',
				request: 'GET /tunnel/x HTTP/1.1\r\nHost: [\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n',
			},
			{
				name: 'invalid request target',
				request: `GET //[ HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`,
			},
		];

		for (const testCase of cases) {
			const response = await sendRaw(port, testCase.request);
			assert.match(
				statusLine(response),
				/^HTTP\/1\.1 400 Bad Request/,
				`${testCase.name}: ${JSON.stringify(response)}`,
			);
			await delay(100);
			assert.equal(child.exitCode, null, `gateway exited after ${testCase.name}\n${readLogs()}`);
			assert.equal(child.signalCode, null, `gateway was killed after ${testCase.name}\n${readLogs()}`);
		}

		const unauthorized = await sendRaw(
			port,
			`GET /tunnel/missing?token=abc HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`,
		);
		assert.match(
			statusLine(unauthorized),
			/^HTTP\/1\.1 401 Unauthorized/,
			JSON.stringify(unauthorized),
		);
		await delay(100);
		assert.equal(child.exitCode, null, `gateway exited after an unknown session\n${readLogs()}`);

		const health = await fetch(`http://127.0.0.1:${port}/health`);
		assert.equal(health.status, 200, `gateway is unhealthy after malformed upgrades\n${readLogs()}`);

		console.log('http upgrade hardening test passed');
	} finally {
		if (child.exitCode === null && child.signalCode === null) {
			child.kill('SIGTERM');
			await Promise.race([
				new Promise(resolve => child.once('exit', resolve)),
				delay(3_000),
			]);
			if (child.exitCode === null && child.signalCode === null) {
				child.kill('SIGKILL');
			}
		}
		await fs.rm(tempDir, { recursive: true, force: true });
	}
}

main().catch(error => {
	console.error(error);
	process.exitCode = 1;
});
