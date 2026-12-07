import assert from 'node:assert/strict';
import path from 'node:path';
import { Readable } from 'node:stream';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const requireFromHere = createRequire(import.meta.url);
const { KubernetesDriver } = requireFromHere(
	path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../out/drivers/kubernetes.js'),
);

const podName = process.env.K8S_TEST_POD ?? 'rwt-k8s-target';
const driver = new KubernetesDriver({
	namespaces: ['default'],
	container: undefined,
	context: undefined,
}, message => console.log(`[k8s-driver] ${message}`));

async function main() {
	assert.equal(await driver.isAvailable(), true, 'Kubernetes API should be available');

	const target = await driver.resolve(podName);
	console.log(`resolved ${podName} -> ${target.uri} (${target.address})`);
	assert.match(target.uri, /^kubernetes:\/\/default\//);

	const byIp = await driver.resolve(target.address);
	assert.equal(byIp.uri, target.uri, 'resolving by pod IP should return the same container');

	const described = target.describe?.();
	assert.equal(described?.namespace, 'default');
	assert.equal(described?.pod, podName);
	assert.equal(typeof described?.podUid, 'string');
	assert.equal(typeof described?.image, 'string');

	const endpoint = await driver.connect(target.uri);
	assert.equal(endpoint.uri, target.uri);
	assert.equal(endpoint.address, target.address);

	const failed = await target.exec(['sh', '-c', 'echo hello-k8s; exit 3']);
	assert.match(failed.stdout, /hello-k8s/);
	assert.equal(failed.exitCode, 3);

	const streamed = await target.exec(
		['sh', '-c', 'echo "FOO=$FOO"; cat'],
		{ env: { FOO: 'bar' }, stdin: Readable.from(['stdin-data\n']) },
	);
	assert.match(streamed.stdout, /FOO=bar/);
	assert.match(streamed.stdout, /stdin-data/);
	assert.equal(streamed.exitCode, 0);

	console.log('kubernetes exec test passed');
}

main().catch(error => {
	console.error(error);
	process.exitCode = 1;
});
