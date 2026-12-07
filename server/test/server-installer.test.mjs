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

function createFakeContainer(id) {
	const state = {
		installed: false,
		capturedTarball: undefined,
		installCommand: '',
		startCommand: '',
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
			if (script.includes('code-server')) {
				state.startCommand = script;
				return { exitCode: 0, stdout: '', stderr: '' };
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

	const first = createFakeContainer('one');
	await installer.ensureServer(first.container, {
		commit: 'smoke-commit',
		quality: 'stable',
		port: 33701,
		connectionToken: 'ABC123',
		sessionId: 'session123',
	});

	assert.equal(requestCount, 1);
	assert.equal(requestedPath, '/commit:smoke-commit/server-linux-x64/stable');
	assert.deepEqual(first.state.capturedTarball, fixture);
	assert.match(first.state.installCommand, /tar -xzf - --strip-components=1/);
	assert.match(first.state.installCommand, /base="\$HOME\/\.vscode-server"/);
	assert.match(first.state.installCommand, /install="\$base\/bin\/smoke-commit"/);
	assert.match(first.state.startCommand, /--start-server/);
	assert.match(first.state.startCommand, /--host=0\.0\.0\.0/);
	assert.match(first.state.startCommand, /--port=33701/);
	assert.match(first.state.startCommand, /--connection-token-file="\$data\/connection-token"/);
	assert.match(first.state.startCommand, /data="\$base\/data\/session123"/);
	assert.match(first.state.startCommand, /--server-data-dir="\$data"/);
	assert.match(first.state.startCommand, /--extensions-dir="\$extensions"/);
	assert.match(first.state.startCommand, /--accept-server-license-terms/);
	assert.match(first.state.startCommand, /--telemetry-level=off/);

	const cacheFile = path.join(cacheDir, 'smoke-commit-linux-x64-stable.tar.gz');
	assert.deepEqual(fs.readFileSync(cacheFile), fixture);

	const second = createFakeContainer('two');
	await installer.ensureServer(second.container, {
		commit: 'smoke-commit',
		quality: 'stable',
		port: 33702,
		connectionToken: 'DEF456',
		sessionId: 'session456',
	});

	assert.equal(requestCount, 1, 'the cached tarball must be reused for the same commit');
	assert.deepEqual(second.state.capturedTarball, fixture);
	assert.match(second.state.startCommand, /--port=33702/);

	const third = createFakeContainer('three');
	third.state.installed = true;
	await installer.ensureServer(third.container, {
		commit: 'smoke-commit',
		quality: 'stable',
		port: 33703,
		connectionToken: 'GHI789',
		sessionId: 'session789',
	});

	assert.equal(requestCount, 1);
	assert.equal(third.state.capturedTarball, undefined, 'an installed server must not be reinstalled');
	assert.match(third.state.startCommand, /--port=33703/);

	console.log('server installer test passed (download + cache reuse + installed reuse)');
}

main().finally(() => {
	server.close();
	fs.rmSync(cacheDir, { recursive: true, force: true });
}).catch(error => {
	console.error(error);
	process.exitCode = 1;
});
