import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const requireFromHere = createRequire(import.meta.url);
const { loadConfig } = requireFromHere('../out/config.js');
const { createDriver } = requireFromHere('../out/drivers/factory.js');

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const fixture = path.join(repoRoot, 'server/test/fixtures/custom-driver.cjs');
const dockerDriver = path.join(repoRoot, 'server/out/drivers/docker.js');
const kubernetesDriver = path.join(repoRoot, 'server/out/drivers/kubernetes.js');

const DOCKER = JSON.stringify(dockerDriver);
const KUBERNETES = JSON.stringify(kubernetesDriver);

async function main() {
	const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rwt-config-'));
	const writeConfig = (name, source) => {
		const file = path.join(configDir, name);
		fs.writeFileSync(file, source);
		return file;
	};

	try {
		await assert.rejects(
			() => loadConfig(['--config', writeConfig('empty.mjs', 'export default {};')]),
			/driver\.kind/,
		);

		const defaults = await loadConfig(['--config', writeConfig('docker-path.mjs', `export default { driver: { kind: ${DOCKER} } };`)]);
		assert.equal(defaults.driver.kind, dockerDriver);
		assert.deepEqual(defaults.driver.options, {});
		assert.equal(defaults.host, '0.0.0.0');
		assert.equal(defaults.port, 8080);
		assert.equal(defaults.targetPort, 33701);
		assert.equal(defaults.publicUrl, undefined);
		assert.equal(defaults.authzUrl, undefined);

		// A bare name is not resolved to a bundled driver; kind is a path.
		await assert.rejects(
			() => loadConfig(['--config', writeConfig('bare-name.mjs', "export default { driver: { kind: 'docker' } };")]),
			/does not exist/,
		);

		const relativeKind = path.relative(configDir, dockerDriver);
		const relative = await loadConfig([
			'--config',
			writeConfig('relative.mjs', `export default { driver: { kind: ${JSON.stringify(relativeKind)} } };`),
		]);
		assert.equal(relative.driver.kind, dockerDriver, 'relative driver paths resolve against the config file');

		const mergedFile = writeConfig('merged.mjs', `
			export default {
				driver: {
					kind: ${KUBERNETES},
					namespaces: ['team-a', 'team-b'],
					container: 'app',
					context: 'ctx',
				},
				port: 9090,
				authzUrl: 'http://authz.test/authorize',
				authzTimeoutMs: 2500,
				serverCacheDir: '/tmp/rwt-cache',
			};
		`);
		const merged = await loadConfig(['--config', mergedFile]);
		assert.equal(merged.driver.kind, kubernetesDriver);
		assert.deepEqual(merged.driver.options, {
			namespaces: ['team-a', 'team-b'],
			container: 'app',
			context: 'ctx',
		});
		assert.equal(merged.port, 9090);
		assert.equal(merged.host, '0.0.0.0');
		assert.equal(merged.authzTimeoutMs, 2500);
		assert.equal(merged.sessionTtlSeconds, 86400);
		assert.equal(merged.wsHeartbeatIntervalMs, 30000);
		assert.equal(merged.reconnectionGraceTimeSeconds, undefined);
		assert.deepEqual(merged.dynamicPort, { start: 10000, end: 65535 });
		assert.equal(merged.serverCacheDir, '/tmp/rwt-cache');
		assert.equal(merged.serverDownloadTimeoutMs, 600000);
		assert.equal(merged.publicUrl, undefined);

		const stringDriver = await loadConfig(['--config', writeConfig('string-driver.mjs', `export default { driver: ${DOCKER} };`)]);
		assert.equal(stringDriver.driver.kind, dockerDriver);
		assert.deepEqual(stringDriver.driver.options, {});

		const equalsForm = await loadConfig([
			`--config=${writeConfig('equals.mjs', `export default { driver: { kind: ${DOCKER} }, port: 8081 };`)}`,
		]);
		assert.equal(equalsForm.port, 8081);

		const fromCommonJs = await loadConfig(['--config', writeConfig('config.js', `
			module.exports = {
				port: 8082,
				driver: {
					kind: ${KUBERNETES},
					namespaces: ['js-ns'],
				},
			};
		`)]);
		assert.equal(fromCommonJs.port, 8082);
		assert.deepEqual(fromCommonJs.driver.options, { namespaces: ['js-ns'] });

		const fromJson = await loadConfig(['--config', writeConfig('config.json', JSON.stringify({
			port: 8083,
			driver: {
				kind: kubernetesDriver,
				namespaces: ['json-ns'],
			},
		}))]);
		assert.equal(fromJson.port, 8083);
		assert.deepEqual(fromJson.driver.options, { namespaces: ['json-ns'] });
		assert.equal(fromJson.host, '0.0.0.0');

		// Every non-kind driver field is passed through untouched; the gateway
		// does not validate or restrict them.
		const customFile = await loadConfig(['--config', writeConfig('custom.mjs', `
			export default {
				driver: {
					kind: ${JSON.stringify(fixture)},
					foo: 'bar',
					nested: { list: [1, 2], flag: true },
					legacyPath: 'x',
				},
			};
		`)]);
		assert.equal(customFile.driver.kind, fixture);
		assert.deepEqual(customFile.driver.options, {
			foo: 'bar',
			nested: { list: [1, 2], flag: true },
			legacyPath: 'x',
		});

		await assert.rejects(() => loadConfig([]), /--config/);
		await assert.rejects(() => loadConfig(['--config']), /requires a value/);
		await assert.rejects(
			() => loadConfig(['--config', writeConfig('array.mjs', 'export default [];')]),
			/default-export an object/,
		);
		await assert.rejects(
			() => loadConfig(['--config', writeConfig('bad-port.mjs', `export default { driver: { kind: ${DOCKER} }, port: '9090' };`)]),
			/port/,
		);
		await assert.rejects(
			() => loadConfig(['--config', writeConfig('bad-ttl.mjs', `export default { driver: { kind: ${DOCKER} }, sessionTtlSeconds: -1 };`)]),
			/sessionTtlSeconds/,
		);
		const noTtl = await loadConfig(['--config', writeConfig('no-ttl.mjs', `export default { driver: { kind: ${DOCKER} }, sessionTtlSeconds: 0 };`)]);
		assert.equal(noTtl.sessionTtlSeconds, 0);
		const heartbeat = await loadConfig(['--config', writeConfig('heartbeat.mjs', `export default { driver: { kind: ${DOCKER} }, wsHeartbeatIntervalMs: 5000 };`)]);
		assert.equal(heartbeat.wsHeartbeatIntervalMs, 5000);
		await assert.rejects(
			() => loadConfig(['--config', writeConfig('bad-heartbeat.mjs', `export default { driver: { kind: ${DOCKER} }, wsHeartbeatIntervalMs: 0 };`)]),
			/wsHeartbeatIntervalMs/,
		);
		const grace = await loadConfig(['--config', writeConfig('grace.mjs', `export default { driver: { kind: ${DOCKER} }, reconnectionGraceTimeSeconds: 300 };`)]);
		assert.equal(grace.reconnectionGraceTimeSeconds, 300);
		await assert.rejects(
			() => loadConfig(['--config', writeConfig('bad-grace.mjs', `export default { driver: { kind: ${DOCKER} }, reconnectionGraceTimeSeconds: 0 };`)]),
			/reconnectionGraceTimeSeconds/,
		);
		const customRange = await loadConfig(['--config', writeConfig('range.mjs', `export default { driver: { kind: ${DOCKER} }, dynamicPort: { start: 20000 } };`)]);
		assert.deepEqual(customRange.dynamicPort, { start: 20000, end: 65535 });
		await assert.rejects(
			() => loadConfig(['--config', writeConfig('bad-range.mjs', `export default { driver: { kind: ${DOCKER} }, dynamicPort: { start: 20000, end: 10000 } };`)]),
			/dynamicPort/,
		);
		await assert.rejects(
			() => loadConfig(['--config', writeConfig('bad-range-port.mjs', `export default { driver: { kind: ${DOCKER} }, dynamicPort: { start: 70000 } };`)]),
			/dynamicPort\.start/,
		);
		await assert.rejects(
			() => loadConfig(['--config', writeConfig('missing-driver.mjs', "export default { driver: { kind: './nope.cjs' } };")]),
			/does not exist/,
		);
		await assert.rejects(
			() => loadConfig(['--config', writeConfig('bad-kind.mjs', 'export default { driver: { kind: 123 } };')]),
			/driver\.kind/,
		);
		await assert.rejects(
			() => loadConfig(['--config', writeConfig('config.txt', 'export default {};')]),
			/\.mjs, \.js, or \.json/,
		);
		await assert.rejects(
			() => loadConfig(['--config', writeConfig('bad.json', '{ bad json')]),
			/valid JSON/,
		);
		await assert.rejects(
			() => loadConfig(['--config', writeConfig('array.json', '[]')]),
			/JSON object/,
		);
	} finally {
		fs.rmSync(configDir, { recursive: true, force: true });
	}

	const docker = await createDriver({
		driver: {
			kind: dockerDriver,
			options: { socket: '/var/run/docker.sock' },
		},
	}, () => { });
	assert.equal(docker.kind, 'docker');

	const custom = await createDriver({
		driver: {
			kind: fixture,
			options: { foo: 'bar' },
		},
	}, () => { });
	assert.equal(custom.kind, 'custom-test');
	assert.deepEqual(custom.section, { foo: 'bar' });
	const target = await custom.resolve('demo');
	assert.equal(target.uri, 'custom://demo');
	assert.equal(target.address, '127.0.0.1');
	assert.deepEqual(target.describe(), { target: 'demo', kind: 'custom-test' });
	assert.equal((await target.exec(['true'])).exitCode, 0);
	assert.deepEqual(await custom.connect('custom://demo'), { uri: 'custom://demo', address: '127.0.0.1' });

	console.log('config and driver selection test passed');
}

main().catch(error => {
	console.error(error);
	process.exitCode = 1;
});
