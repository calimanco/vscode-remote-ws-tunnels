import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const requireFromHere = createRequire(import.meta.url);
const { ServerInstaller } = requireFromHere(
	path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../out/serverInstaller.js'),
);

const fixture = Buffer.from('fixture-vscode-server-tarball');
const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rwt-installer-'));

let requestCount = 0;
let requestedPath = '';
const server = http.createServer((req, res) => {
	requestCount += 1;
	requestedPath = req.url ?? '';
	res.writeHead(200, {
		'content-type': 'application/octet-stream',
		'content-length': fixture.length,
	});
	res.end(fixture);
});

function createFakeContainer(id, port, pid) {
	const state = {
		installed: false,
		capturedTarball: undefined,
		installCommand: '',
		startCommand: '',
		control: undefined,
		stopped: false,
		pidAlive: true,
	};
	const container = {
		id,
		name: `fake-target-${id}`,
		address: '127.0.0.1',
		async exec(command, options = {}) {
			const script = command.join('\n');
			if (script.includes('uname -m')) {
				return { exitCode: 0, stdout: 'x86_64\n', stderr: '' };
			}
			if (script.includes('/etc/alpine-release')) {
				return { exitCode: 1, stdout: '', stderr: '' };
			}
			if (script.includes('tar -xzf -')) {
				state.installCommand = script;
				const chunks = [];
				for await (const chunk of options.stdin) {
					chunks.push(chunk);
				}
				state.capturedTarball = Buffer.concat(chunks);
				state.installed = true;
				return { exitCode: 0, stdout: '', stderr: '' };
			}
			if (script.includes('test -x')) {
				return { exitCode: state.installed ? 0 : 1, stdout: '', stderr: '' };
			}
			if (script.includes('cat >')) {
				const chunks = [];
				for await (const chunk of options.stdin) {
					chunks.push(chunk);
				}
				state.control = JSON.parse(Buffer.concat(chunks).toString('utf8'));
				return { exitCode: 0, stdout: '', stderr: '' };
			}
			if (script.includes('cat "') && script.includes('.json')) {
				if (!state.control) {
					return { exitCode: 1, stdout: '', stderr: '' };
				}
				return { exitCode: 0, stdout: JSON.stringify(state.control), stderr: '' };
			}
			if (script.includes('cat "') && script.includes('.pid')) {
				return { exitCode: 0, stdout: `${pid}\n`, stderr: '' };
			}
			if (script.includes('kill -0')) {
				return { exitCode: state.pidAlive ? 0 : 1, stdout: '', stderr: '' };
			}
			if (script.includes('kill ')) {
				state.stopped = true;
				state.pidAlive = false;
				state.control = undefined;
				return { exitCode: 0, stdout: '', stderr: '' };
			}
			if (script.includes('Extension host agent listening on')) {
				return { exitCode: 0, stdout: `Extension host agent listening on ${port}\n`, stderr: '' };
			}
			if (script.includes('--start-server')) {
				state.startCommand = script;
				return { exitCode: 0, stdout: '', stderr: '' };
			}
			if (script.includes('tail -n 40')) {
				return { exitCode: 0, stdout: `listening on ${port}\n`, stderr: '' };
			}
			return { exitCode: 0, stdout: '', stderr: '' };
		},
	};
	return { container, state };
}

async function main() {
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
	const address = server.address();
	assert.notEqual(address, null);
	assert.equal(typeof address, 'object');
	const port = address.port;

	const template = `http://127.0.0.1:${port}/commit:\${commit}/server-\${platform}-\${arch}/\${quality}`;
	const installer = new ServerInstaller({
		serverDownloadUrlTemplate: template,
		serverCacheDir: cacheDir,
		serverDownloadTimeoutMs: 5000,
		serverInstallDir: '$HOME/.vscode-server',
	}, message => console.log(`[installer] ${message}`));

	const first = createFakeContainer('one', 41234, 5678);
	const firstControlFile = installer.controlFile('key-one');
	const firstStarted = await installer.ensureServer(first.container, {
		commit: 'smoke-commit',
		quality: 'stable',
		connectionToken: 'ABC123',
		sessionId: 'session123',
		subject: 'public',
		uri: 'test://scope/target-one',
		controlFile: firstControlFile,
		portStart: 41000,
		portEnd: 42000,
		reconnectionGraceTimeSeconds: 300,
	});

	assert.equal(requestCount, 1);
	assert.equal(requestedPath, '/commit:smoke-commit/server-linux-x64/stable');
	assert.deepEqual(first.state.capturedTarball, fixture);
	assert.match(first.state.installCommand, /tar -xzf - --strip-components=1/);
	assert.match(first.state.installCommand, /base="\$HOME\/\.vscode-server"/);
	assert.match(first.state.installCommand, /install="\$base\/bin\/smoke-commit"/);
	assert.match(first.state.startCommand, /--start-server/);
	assert.match(first.state.startCommand, /--host=0\.0\.0\.0/);
	assert.match(first.state.startCommand, /--port=41000-42000/);
	assert.match(first.state.startCommand, /--connection-token-file="\$data\/connection-token"/);
	assert.match(first.state.startCommand, /data="\$base\/data\/session123"/);
	assert.match(first.state.startCommand, /--server-data-dir="\$data"/);
	assert.match(first.state.startCommand, /--extensions-dir="\$extensions"/);
	assert.match(first.state.startCommand, /--accept-server-license-terms/);
	assert.match(first.state.startCommand, /--telemetry-level=off/);
	assert.match(first.state.startCommand, /--enable-remote-auto-shutdown/);
	assert.match(first.state.startCommand, /--reconnection-grace-time=300/);
	assert.equal(firstStarted.port, 41234);
	assert.equal(firstStarted.pid, 5678);
	assert.deepEqual(first.state.control, {
		version: 1,
		commit: 'smoke-commit',
		quality: 'stable',
		subject: 'public',
		uri: 'test://scope/target-one',
		sessionId: 'session123',
		port: 41234,
		token: 'ABC123',
		pid: 5678,
		startedAt: first.state.control.startedAt,
	});
	assert.equal(typeof first.state.control.startedAt, 'string');
	assert.deepEqual(await installer.loadControl(first.container, firstControlFile), first.state.control);
	assert.equal(await installer.isPidAlive(first.container, 5678), true);
	await installer.stopServer(first.container, firstControlFile, 5678);
	assert.equal(first.state.stopped, true);
	assert.equal(await installer.loadControl(first.container, firstControlFile), undefined);
	assert.equal(await installer.isPidAlive(first.container, 5678), false);

	const cacheFile = path.join(cacheDir, 'smoke-commit-linux-x64-stable.tar.gz');
	assert.deepEqual(fs.readFileSync(cacheFile), fixture);

	const second = createFakeContainer('two', 41235, 5679);
	const secondStarted = await installer.ensureServer(second.container, {
		commit: 'smoke-commit',
		quality: 'stable',
		connectionToken: 'DEF456',
		sessionId: 'session456',
		subject: 'public',
		uri: 'test://scope/target-two',
		controlFile: installer.controlFile('key-two'),
		portStart: 41000,
		portEnd: 42000,
	});

	assert.equal(requestCount, 1, 'the cached tarball must be reused for the same commit');
	assert.deepEqual(second.state.capturedTarball, fixture);
	assert.equal(secondStarted.port, 41235);
	assert.match(second.state.startCommand, /--port=41000-42000/);
	assert.doesNotMatch(second.state.startCommand, /--reconnection-grace-time/);

	const third = createFakeContainer('three', 41236, 5680);
	third.state.installed = true;
	const thirdStarted = await installer.ensureServer(third.container, {
		commit: 'smoke-commit',
		quality: 'stable',
		connectionToken: 'GHI789',
		sessionId: 'session789',
		subject: 'public',
		uri: 'test://scope/target-three',
		controlFile: installer.controlFile('key-three'),
		portStart: 41000,
		portEnd: 42000,
		reconnectionGraceTimeSeconds: 300,
	});

	assert.equal(requestCount, 1);
	assert.equal(third.state.capturedTarball, undefined, 'an installed server must not be reinstalled');
	assert.equal(thirdStarted.port, 41236);
	assert.match(third.state.startCommand, /--port=41000-42000/);

	console.log('server installer test passed (download + cache reuse + installed reuse)');
}

main().finally(() => {
	server.close();
	fs.rmSync(cacheDir, { recursive: true, force: true });
}).catch(error => {
	console.error(error);
	process.exitCode = 1;
});
