import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { cp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Packages the esbuild output from `npm run bundle:server` into a core archive
// plus one archive per driver. No archive needs `npm install` or ships
// node_modules/package.json.

// Source maps are not needed at runtime (Node only reads them with
// --enable-source-maps) and roughly triple the archive size, so they are left
// out unless RWT_PACKAGE_SOURCEMAP=1 asks for a debug build.
const shipSourcemaps = process.env.RWT_PACKAGE_SOURCEMAP === '1';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const serverDir = path.join(root, 'server');
const distDir = path.join(serverDir, 'dist');
const packageJsonPath = path.join(serverDir, 'package.json');
const packageJson = JSON.parse(await readFile(packageJsonPath, 'utf8'));
const version = String(packageJson.version);
const packageName = `rwt-gateway-bundled-${version}`;
const releaseDir = path.join(root, 'release');
const packageDir = path.join(releaseDir, packageName);
const defaultConfigPath = path.join(serverDir, 'default.config.mjs');

// Maps are optional (RWT_BUNDLE_SOURCEMAP=0 skips them).
async function copyOptionalMap(source, destination) {
	await cp(source, destination).catch(error => {
		if (error.code !== 'ENOENT') {
			throw error;
		}
	});
}

async function createArchive(name, { contentsOnly = false } = {}) {
	const archivePath = path.join(releaseDir, `${name}.tar.gz`);
	await rm(archivePath, { force: true });
	// Driver archives are overlays: their contents (`drivers/<name>.cjs`) are
	// extracted straight into the gateway directory, without an extra
	// version-named top-level directory.
	const source = contentsOnly ? path.join(releaseDir, name) : releaseDir;
	const target = contentsOnly ? '.' : name;
	execFileSync('tar', ['-czf', archivePath, '-C', source, target], { stdio: 'inherit' });

	const checksum = createHash('sha256').update(await readFile(archivePath)).digest('hex');
	const checksumPath = `${archivePath}.sha256`;
	await writeFile(checksumPath, `${checksum}  ${name}.tar.gz\n`);

	console.log(`[package:server] ${archivePath}`);
	console.log(`[package:server] ${checksumPath}`);
}

await rm(packageDir, { recursive: true, force: true });
await mkdir(packageDir, { recursive: true });

await cp(path.join(distDir, 'gateway.cjs'), path.join(packageDir, 'gateway.cjs'));
if (shipSourcemaps) {
	await copyOptionalMap(path.join(distDir, 'gateway.cjs.map'), path.join(packageDir, 'gateway.cjs.map'));
}
await cp(defaultConfigPath, path.join(packageDir, 'default.config.mjs'));
await cp(path.join(serverDir, 'README.md'), path.join(packageDir, 'README.md'));
await cp(path.join(serverDir, 'README.en.md'), path.join(packageDir, 'README.en.md'));
await cp(path.join(serverDir, 'deploy'), path.join(packageDir, 'deploy'), { recursive: true });

await createArchive(packageName);

// One archive per driver. Extract it next to gateway.cjs; the archive keeps
// the `drivers/<name>.cjs` layout the gateway loads by path.
const driverFiles = await readdir(path.join(distDir, 'drivers'));
const drivers = [...new Set(
	driverFiles
		.filter(file => file.endsWith('.cjs'))
		.map(file => path.basename(file, '.cjs')),
)].sort();
if (drivers.length === 0) {
	throw new Error('No driver bundles found in server/dist/drivers; run `npm run bundle:server` first.');
}

for (const driver of drivers) {
	const driverPackageName = `rwt-gateway-driver-${driver}-${version}`;
	const driverPackageDir = path.join(releaseDir, driverPackageName);
	const driverDir = path.join(driverPackageDir, 'drivers');
	await rm(driverPackageDir, { recursive: true, force: true });
	await mkdir(driverDir, { recursive: true });
	await cp(path.join(distDir, 'drivers', `${driver}.cjs`), path.join(driverDir, `${driver}.cjs`));
	if (shipSourcemaps) {
		await copyOptionalMap(
			path.join(distDir, 'drivers', `${driver}.cjs.map`),
			path.join(driverDir, `${driver}.cjs.map`),
		);
	}
	await createArchive(driverPackageName, { contentsOnly: true });
}
