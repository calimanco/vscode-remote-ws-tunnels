import { mkdir, rm } from 'node:fs/promises';
import { isBuiltin } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

// Builds the gateway into a small core bundle plus one bundle per built-in
// driver. Only the driver named by `driver.kind` is loaded at runtime, so the
// core never pulls in dockerode or @kubernetes/client-node.
//
// Environment:
//   RWT_BUNDLE_MINIFY=0     disable minification (bigger, easier to debug)
//   RWT_BUNDLE_SOURCEMAP=0  skip the external .map files

const serverDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = path.join(serverDir, 'dist');

// Optional packages that are required inside try/catch and fall back to a
// pure-JavaScript path when absent, so leaving them out keeps the bundles
// portable: `ws` probes bufferutil/utf-8-validate, `ssh2` (via cpu-features)
// probes its native binding, and `debug` probes supports-color. The `.node`
// binaries shipped by ssh2 are externalized for the same reason.
const optionalNative = ['bufferutil', 'utf-8-validate', 'cpu-features', 'supports-color'];

const entries = [
	{
		name: 'gateway',
		entry: 'src/index.ts',
		// Third-party code that must never end up in the core bundle.
		forbidden: [/node_modules\/(?:dockerode|docker-modem|ssh2|@kubernetes)\//, /src\/drivers\/(?:docker|kubernetes)\.ts$/],
	},
	{
		name: 'drivers/docker',
		entry: 'src/drivers/docker.ts',
		forbidden: [/node_modules\/@kubernetes\//, /src\/drivers\/kubernetes\.ts$/],
	},
	{
		name: 'drivers/kubernetes',
		entry: 'src/drivers/kubernetes.ts',
		forbidden: [/node_modules\/(?:dockerode|docker-modem|ssh2)\//, /src\/drivers\/docker\.ts$/],
	},
];

const minify = process.env.RWT_BUNDLE_MINIFY !== '0';
const sourcemap = process.env.RWT_BUNDLE_SOURCEMAP !== '0';

await rm(outDir, { recursive: true, force: true });
await mkdir(outDir, { recursive: true });

const result = await build({
	// Keep esbuild's path bookkeeping anchored to the server directory so the
	// script works from any current working directory.
	absWorkingDir: serverDir,
	entryPoints: entries.map(entry => ({ in: entry.entry, out: entry.name })),
	outdir: 'dist',
	outExtension: { '.js': '.cjs' },
	bundle: true,
	platform: 'node',
	target: 'node22',
	format: 'cjs',
	minify,
	sourcemap: sourcemap ? 'external' : false,
	external: optionalNative,
	plugins: [
		{
			name: 'native-node-addons',
			setup(build) {
				build.onResolve({ filter: /\.node$/ }, args => ({ path: args.path, external: true }));
			},
		},
	],
	metafile: true,
	logLevel: 'warning',
});

for (const entry of entries) {
	const output = findOutput(result.metafile, entry, `${entry.name}.cjs`);
	if (!output) {
		throw new Error(`esbuild produced no output for '${entry.name}'.`);
	}

	// Everything a bundle still loads at runtime must be either a Node
	// builtin or one of the optional packages above; anything else means a
	// dependency slipped out and the artifact is no longer self-contained.
	const runtimeRequires = [...new Set(
		output.meta.imports
			.filter(item => item.external && !isBuiltin(item.path))
			.map(item => item.path),
	)].filter(name => !optionalNative.includes(name) && !name.endsWith('.node'));
	if (runtimeRequires.length > 0) {
		throw new Error(`'${entry.name}' still loads external modules: ${runtimeRequires.join(', ')}`);
	}

	// The split only pays off if the core and the drivers stay independent.
	const leaked = Object.keys(output.meta.inputs)
		.filter(input => entry.forbidden.some(pattern => pattern.test(input)));
	if (leaked.length > 0) {
		throw new Error(`'${entry.name}' unexpectedly bundles: ${leaked.join(', ')}`);
	}

	const kib = (output.meta.bytes / 1024).toFixed(0);
	console.log(`[bundle] ${output.relative} ${kib} KiB${minify ? ' (minified)' : ''}`);
}

function findOutput(metafile, entry, relativeOutfile) {
	// Metafile paths are relative to absWorkingDir (the server directory).
	const wanted = path.resolve(serverDir, 'dist', relativeOutfile);
	const display = path.relative(path.dirname(serverDir), wanted);
	const byPath = Object.entries(metafile.outputs)
		.find(([key]) => path.resolve(serverDir, key) === wanted);
	if (byPath) {
		return { meta: byPath[1], relative: display };
	}
	const entryPath = path.resolve(serverDir, entry.entry);
	const byEntry = Object.values(metafile.outputs)
		.find(output => output.entryPoint && path.resolve(serverDir, output.entryPoint) === entryPath);
	return byEntry ? { meta: byEntry, relative: display } : null;
}
