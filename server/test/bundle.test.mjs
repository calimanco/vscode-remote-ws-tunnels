import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { isBuiltin } from 'node:module';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Verifies the split bundle produced by scripts/bundle.mjs:
//  - the core gateway and each driver bundle are self-contained,
//  - the gateway boots from a directory with no node_modules,
//  - only the driver named by driver.kind is loaded, so the unused driver
//    bundle can be left out (or deleted) without breaking the gateway.

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const distDir = path.join(repoRoot, 'server/dist');
const fixturePath = path.join(repoRoot, 'server/test/fixtures/custom-driver.cjs');

// `ws` and `ssh2` probe these inside try/catch and fall back to pure JS.
const optionalRuntime = new Set(['bufferutil', 'utf-8-validate', 'cpu-features', 'supports-color']);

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

async function spawnGateway(bundle, tempDir, configSource) {
	const port = await getFreePort();
	const configPath = path.join(tempDir, `gateway-${port}.config.mjs`);
	await fs.writeFile(configPath, configSource.replaceAll('__PORT__', String(port)));
	const child = spawn(process.execPath, [bundle, '--config', configPath], {
		cwd: tempDir,
		stdio: ['ignore', 'pipe', 'pipe'],
		env: {
			...process.env,
			// Keep the kubernetes driver from reading the developer's kubeconfig.
			HOME: tempDir,
			KUBECONFIG: path.join(tempDir, 'no-kubeconfig'),
			NODE_PATH: '',
		},
	});
	let logs = '';
	child.stdout.on('data', chunk => {
		logs += chunk;
	});
	child.stderr.on('data', chunk => {
		logs += chunk;
	});
	child.on('error', error => {
		logs += `spawn error: ${error.message}\n`;
	});
	return { child, logs: () => logs, port };
}

async function waitForHealth(gateway, port) {
	const deadline = Date.now() + 10_000;
	while (Date.now() < deadline) {
		if (gateway.child.exitCode !== null || gateway.child.signalCode !== null) {
			throw new Error(`gateway exited during startup\n${gateway.logs()}`);
		}
		try {
			const response = await fetch(`http://127.0.0.1:${port}/health`);
			if (response.ok) {
				return response.json();
			}
		} catch {
			// not listening yet
		}
		await delay(100);
	}
	throw new Error(`gateway did not become healthy\n${gateway.logs()}`);
}

async function bootGateway(bundle, tempDir, configSource, expectedDriver) {
	const gateway = await spawnGateway(bundle, tempDir, configSource);
	try {
		const health = await waitForHealth(gateway, gateway.port);
		assert.deepEqual(health, { ok: true, driver: expectedDriver }, gateway.logs());
		return gateway;
	} catch (error) {
		if (gateway.child.exitCode === null) {
			gateway.child.kill('SIGKILL');
		}
		throw error;
	}
}

async function stopGateway(child) {
	if (child.exitCode !== null || child.signalCode !== null) {
		return;
	}
	child.kill('SIGTERM');
	await Promise.race([new Promise(resolve => child.once('exit', resolve)), delay(5_000)]);
	if (child.exitCode === null && child.signalCode === null) {
		child.kill('SIGKILL');
		throw new Error('gateway ignored SIGTERM');
	}
}

async function expectStartupFailure(bundle, tempDir, configSource, pattern) {
	const gateway = await spawnGateway(bundle, tempDir, configSource);
	const exited = await Promise.race([
		new Promise(resolve => gateway.child.once('exit', code => resolve({ code }))),
		delay(10_000).then(() => null),
	]);
	if (!exited) {
		gateway.child.kill('SIGKILL');
		throw new Error(`gateway did not fail as expected\n${gateway.logs()}`);
	}
	assert.notEqual(exited.code, 0, gateway.logs());
	assert.match(gateway.logs(), pattern);
}

async function assertSelfContained(bundlePath) {
	const source = await fs.readFile(bundlePath, 'utf8');
	const specifiers = new Set();
	for (const match of source.matchAll(/(?:\brequire|\bimport)\(\s*['"]([^'"]+)['"]\s*\)/g)) {
		specifiers.add(match[1]);
	}
	const leaked = [...specifiers]
		.filter(name => !isBuiltin(name) && !optionalRuntime.has(name) && !name.endsWith('.node'));
	assert.deepEqual(leaked, [], `${path.basename(bundlePath)} still loads external modules: ${leaked.join(', ')}`);
	return source;
}

async function main() {
	const coreSource = await assertSelfContained(path.join(distDir, 'gateway.cjs'));
	await assertSelfContained(path.join(distDir, 'drivers/docker.cjs'));
	const kubernetesSource = await assertSelfContained(path.join(distDir, 'drivers/kubernetes.cjs'));

	// The core must not carry the drivers' dependencies.
	assert.ok(!coreSource.includes('loadFromCluster'), 'core bundle contains the kubernetes client');
	assert.ok(kubernetesSource.includes('loadFromCluster'), 'kubernetes bundle is missing the inlined client');
	assert.ok(coreSource.length * 10 < kubernetesSource.length, 'core bundle is suspiciously large');

	// Boot from a directory that has no node_modules anywhere above it.
	const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rwt-bundle-'));
	await fs.cp(distDir, tempDir, { recursive: true });
	const isolatedBundle = path.join(tempDir, 'gateway.cjs');

	try {
		const custom = await bootGateway(isolatedBundle, tempDir, `export default {
			driver: { kind: ${JSON.stringify(fixturePath)} },
			host: '127.0.0.1',
			port: __PORT__,
			serverCacheDir: ${JSON.stringify(path.join(tempDir, 'cache'))},
		};
		`, 'custom-test');
		await stopGateway(custom.child);
		assert.doesNotMatch(custom.logs(), /Cannot find module/);

		const dockerConfig = `export default {
			driver: { kind: './drivers/docker.cjs', socket: '/nonexistent/docker.sock' },
			host: '127.0.0.1',
			port: __PORT__,
			serverCacheDir: ${JSON.stringify(path.join(tempDir, 'cache'))},
		};
		`;
		const docker = await bootGateway(isolatedBundle, tempDir, dockerConfig, 'docker');
		await stopGateway(docker.child);

		// The gateway only loads the driver named in the config: dropping the
		// kubernetes bundle must not affect a docker deployment.
		await fs.rm(path.join(tempDir, 'drivers/kubernetes.cjs'));
		const dockerOnly = await bootGateway(isolatedBundle, tempDir, dockerConfig, 'docker');
		await stopGateway(dockerOnly.child);

		await expectStartupFailure(isolatedBundle, tempDir, `export default {
			driver: { kind: './drivers/kubernetes.cjs', namespaces: ['default'] },
			host: '127.0.0.1',
			port: __PORT__,
		};
		`, /does not exist/);
	} finally {
		await fs.rm(tempDir, { recursive: true, force: true });
	}

	console.log('bundle test passed');
}

main().catch(error => {
	console.error(error);
	process.exitCode = 1;
});
