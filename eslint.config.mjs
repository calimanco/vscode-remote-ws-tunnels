import js from '@eslint/js';
import { defineConfig, globalIgnores } from 'eslint/config';
import tseslint from 'typescript-eslint';

const nodeTestGlobals = {
	Buffer: 'readonly',
	clearTimeout: 'readonly',
	console: 'readonly',
	exports: 'readonly',
	fetch: 'readonly',
	module: 'readonly',
	process: 'readonly',
	require: 'readonly',
	setTimeout: 'readonly',
	URL: 'readonly',
};

export default defineConfig(
	globalIgnores(['extension/out/', 'server/out/', 'release/', 'extension/src/vscode.proposed.*.d.ts']),
	js.configs.recommended,
	tseslint.configs.recommended,
	{
		files: ['server/scripts/**/*.mjs'],
		languageOptions: { globals: nodeTestGlobals },
	},
	{
		files: ['server/test/**/*.{js,mjs,cjs}'],
		languageOptions: { globals: nodeTestGlobals },
		rules: {
			'@typescript-eslint/no-require-imports': 'off',
		},
	},
);
