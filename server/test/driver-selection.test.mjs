import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const requireFromHere = createRequire(import.meta.url);
const { loadConfig } = requireFromHere('../out/config.js');
const { createDriver } = requireFromHere('../out/drivers/factory.js');

const fixture = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'fixtures/custom-driver.cjs');

async function main() {
	const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rwt-config-'));
	const writeConfig = (name, source) => {
		const file = path.join(configDir, name);
		fs.writeFileSync(file, source);
		return file;
	};

	try {
		const defaults = await loadConfig(['--config', writeConfig('empty.mjs', 'export default {};')]);
		assert.equal(defaults.driver.kind, 'auto');
		assert.deepEqual(defaults.driver.configs.kubernetes.namespaces, []);
		assert.equal(defaults.driver.configs.docker.socket, '/var/run/docker.sock');
		assert.equal(defaults.host, '0.0.0.0');
		assert.equal(defaults.port, 8080);
		assert.equal(defaults.targetPort, 33701);
		assert.equal(defaults.publicUrl, undefined);
		assert.equal(defaults.authzUrl, undefined);

		const mergedFile = writeConfig('merged.mjs', `
			export default {
				driver: {
					kind: 'kubernetes',
					configs: {
						kubernetes: { namespaces: ['team-a', 'team-b'] },
					},
				},
				port: 9090,
				authzUrl: 'http://authz.test/authorize',
				authzTimeoutMs: 2500,
				serverCacheDir: '/tmp/rwt-cache',
			};
		`);
		const merged = await loadConfig(['--config', mergedFile]);
		assert.equal(merged.driver.kind, 'kubernetes');
		assert.deepEqual(merged.driver.configs.kubernetes.namespaces, ['team-a', 'team-b']);
		assert.equal(merged.driver.configs.docker.socket, '/var/run/docker.sock');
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

		const stringDriver = await loadConfig(['--config', writeConfig('string-driver.mjs', "export default { driver: 'docker' };")]);
		assert.equal(stringDriver.driver.kind, 'docker');
		assert.equal(stringDriver.driver.configs.docker.socket, '/var/run/docker.sock');

		const equalsForm = await loadConfig([`--config=${writeConfig('equals.mjs', 'export default { port: 8081 };')}`]);
		assert.equal(equalsForm.port, 8081);

		const fromCommonJs = await loadConfig(['--config', writeConfig('config.js', `
			module.exports = {
				port: 8082,
				driver: {
					kind: 'kubernetes',
					configs: { kubernetes: { namespaces: ['js-ns'] } },
				},
			};
		`)]);
		assert.equal(fromCommonJs.port, 8082);
		assert.deepEqual(fromCommonJs.driver.configs.kubernetes.namespaces, ['js-ns']);

		const fromJson = await loadConfig(['--config', writeConfig('config.json', JSON.stringify({
			port: 8083,
			driver: {
				kind: 'kubernetes',
				configs: { kubernetes: { namespaces: ['json-ns'] } },
			},
		}))]);
		assert.equal(fromJson.port, 8083);
		assert.deepEqual(fromJson.driver.configs.kubernetes.namespaces, ['json-ns']);
		assert.equal(fromJson.host, '0.0.0.0');

		const customFile = await loadConfig(['--config', writeConfig('custom.mjs', `
			export default {
				driver: {
					kind: 'custom-test',
					path: ${JSON.stringify(fixture)},
					configs: {
						'custom-test': { foo: 'bar' },
					},
				},
			};
		`)]);
		assert.equal(customFile.driver.kind, 'custom-test');
		assert.equal(customFile.driver.path, fixture);
		assert.deepEqual(customFile.driver.configs['custom-test'], { foo: 'bar' });

		await assert.rejects(() => loadConfig([]), /--config/);
		await assert.rejects(() => loadConfig(['--config']), /requires a value/);
		await assert.rejects(
			() => loadConfig(['--config', writeConfig('array.mjs', 'export default [];')]),
			/default-export an object/,
		);
		await assert.rejects(
			() => loadConfig(['--config', writeConfig('bad-port.mjs', "export default { port: '9090' };")]),
			/port/,
		);
		await assert.rejects(
			() => loadConfig(['--config', writeConfig('bad-ttl.mjs', 'export default { sessionTtlSeconds: -1 };')]),
			/sessionTtlSeconds/,
		);
		const noTtl = await loadConfig(['--config', writeConfig('no-ttl.mjs', 'export default { sessionTtlSeconds: 0 };')]);
		assert.equal(noTtl.sessionTtlSeconds, 0);
		const heartbeat = await loadConfig(['--config', writeConfig('heartbeat.mjs', 'export default { wsHeartbeatIntervalMs: 5000 };')]);
		assert.equal(heartbeat.wsHeartbeatIntervalMs, 5000);
		await assert.rejects(
			() => loadConfig(['--config', writeConfig('bad-heartbeat.mjs', 'export default { wsHeartbeatIntervalMs: 0 };')]),
			/wsHeartbeatIntervalMs/,
		);
		const grace = await loadConfig(['--config', writeConfig('grace.mjs', 'export default { reconnectionGraceTimeSeconds: 300 };')]);
		assert.equal(grace.reconnectionGraceTimeSeconds, 300);
		await assert.rejects(
			() => loadConfig(['--config', writeConfig('bad-grace.mjs', 'export default { reconnectionGraceTimeSeconds: 0 };')]),
			/reconnectionGraceTimeSeconds/,
		);
		const customRange = await loadConfig(['--config', writeConfig('range.mjs', 'export default { dynamicPort: { start: 20000 } };')]);
		assert.deepEqual(customRange.dynamicPort, { start: 20000, end: 65535 });
		await assert.rejects(
			() => loadConfig(['--config', writeConfig('bad-range.mjs', 'export default { dynamicPort: { start: 20000, end: 10000 } };')]),
			/dynamicPort/,
		);
		await assert.rejects(
			() => loadConfig(['--config', writeConfig('bad-range-port.mjs', 'export default { dynamicPort: { start: 70000 } };')]),
			/dynamicPort\.start/,
		);
		await assert.rejects(
			() => loadConfig(['--config', writeConfig('custom-no-path.mjs', "export default { driver: { kind: 'nope' } };")]),
			/driver\.path/,
		);
		await assert.rejects(
			() => loadConfig(['--config', writeConfig('bad-kind.mjs', 'export default { driver: { kind: 123 } };')]),
			/driver\.kind/,
		);
		await assert.rejects(
			() => loadConfig(['--config', writeConfig('old-shape.mjs', "export default { driver: { kind: 'kubernetes', kubernetes: {} } };")]),
			/Unknown driver field 'kubernetes'/,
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
			kind: 'docker',
			configs: { docker: { socket: '/var/run/docker.sock' } },
		},
	}, () => { });
	assert.equal(docker.kind, 'docker');

	const custom = await createDriver({
		driver: {
			kind: 'custom-test',
			path: fixture,
			configs: { 'custom-test': { foo: 'bar' } },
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
