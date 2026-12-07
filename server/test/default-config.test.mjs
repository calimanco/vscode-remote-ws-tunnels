import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const requireFromHere = createRequire(import.meta.url);
const { DEFAULT_CONFIG } = requireFromHere('../out/config.js');

const defaultConfigPath = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	'../default.config.mjs',
);
const fileConfig = (await import(pathToFileURL(defaultConfigPath).href)).default;

assert.deepEqual(
	fileConfig,
	DEFAULT_CONFIG,
	'default.config.mjs must stay in sync with DEFAULT_CONFIG in server/src/config.ts',
);
console.log('default.config.mjs matches built-in defaults');
