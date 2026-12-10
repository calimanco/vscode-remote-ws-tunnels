import * as os from 'node:os';
import * as path from 'node:path';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

export interface DriverSelection {
	readonly kind: string;
	readonly path?: string;
	readonly configs: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
}

const DEFAULT_DRIVER_CONFIGS: Record<string, Record<string, unknown>> = {
	docker: {
		socket: '/var/run/docker.sock',
	},
	kubernetes: {
		namespaces: [],
		container: undefined,
		context: undefined,
	},
};

const DEFAULT_SERVER_DOWNLOAD_URL_TEMPLATE = 'https://update.code.visualstudio.com/commit:${commit}/server-${platform}-${arch}/${quality}';

export interface DynamicPortRange {
	readonly start: number;
	readonly end: number;
}

export interface GatewayConfig {
	readonly driver: DriverSelection;
	readonly host: string;
	readonly port: number;
	readonly publicUrl: string | undefined;
	readonly authzUrl: string | undefined;
	readonly authzToken: string | undefined;
	readonly authzTimeoutMs: number;
	readonly sessionTtlSeconds: number;
	readonly wsHeartbeatIntervalMs: number;
	readonly reconnectionGraceTimeSeconds: number | undefined;
	readonly dynamicPort: DynamicPortRange;
	readonly targetPort: number;
	readonly prepareCommand: string | undefined;
	readonly readyTimeoutMs: number;
	readonly serverDownloadUrlTemplate: string;
	readonly serverCacheDir: string;
	readonly serverDownloadTimeoutMs: number;
	readonly serverInstallDir: string;
}

export const DEFAULT_CONFIG: Record<string, unknown> = {
	driver: {
		kind: 'auto',
		configs: DEFAULT_DRIVER_CONFIGS,
	},
	host: '0.0.0.0',
	port: 8080,
	publicUrl: undefined,
	authzUrl: undefined,
	authzToken: undefined,
	authzTimeoutMs: 3_000,
	sessionTtlSeconds: 86_400,
	wsHeartbeatIntervalMs: 30_000,
	reconnectionGraceTimeSeconds: undefined,
	dynamicPort: {
		start: 10_000,
		end: 65_535,
	},
	targetPort: 33701,
	prepareCommand: undefined,
	readyTimeoutMs: 30_000,
	serverDownloadUrlTemplate: DEFAULT_SERVER_DOWNLOAD_URL_TEMPLATE,
	serverCacheDir: path.join(os.tmpdir(), 'remote-ws-tunnels-servers'),
	serverDownloadTimeoutMs: 600_000,
	serverInstallDir: '$HOME/.vscode-server',
};

export class ConfigError extends Error {
	constructor(message: string, options?: ErrorOptions) {
		super(message, options);
		this.name = 'ConfigError';
	}
}

export async function loadConfig(argv: string[] = process.argv.slice(2)): Promise<GatewayConfig> {
	const configPath = readConfigArg(argv);
	if (!configPath) {
		throw new ConfigError("Missing '--config <path>'; a .mjs, .js, or .json config file is required.");
	}

	const fileConfig = await loadConfigFile(configPath);
	const merged = mergeConfig(DEFAULT_CONFIG, fileConfig);
	return normalizeConfig(merged);
}

function readConfigArg(argv: string[]): string | undefined {
	for (let index = 0; index < argv.length; index++) {
		const arg = argv[index];
		if (arg === '--config') {
			const value = argv[index + 1];
			if (!value) {
				throw new ConfigError("'--config' requires a value.");
			}
			return value;
		}
		if (arg.startsWith('--config=')) {
			const value = arg.slice('--config='.length);
			if (!value) {
				throw new ConfigError("'--config' requires a value.");
			}
			return value;
		}
	}
	return undefined;
}

async function loadConfigFile(configPath: string): Promise<Record<string, unknown>> {
	const resolvedPath = path.isAbsolute(configPath) ? configPath : path.resolve(process.cwd(), configPath);
	const extension = path.extname(resolvedPath).toLowerCase();
	if (extension !== '.mjs' && extension !== '.js' && extension !== '.json') {
		throw new ConfigError(`Config file must use the .mjs, .js, or .json extension: '${resolvedPath}'.`);
	}

	if (extension === '.json') {
		return loadJsonConfig(resolvedPath);
	}

	let loaded: unknown;
	try {
		loaded = await import(pathToFileURL(resolvedPath).href);
	} catch (err) {
		throw new ConfigError(
			`Cannot load config '${resolvedPath}': ${errorMessage(err)}. ` +
			'Use .mjs for ESM syntax, .js for CommonJS (or ESM when the nearest package.json sets "type": "module"), or .json for static values.',
			{ cause: err },
		);
	}
	const exported = isPlainObject(loaded) ? loaded.default : undefined;
	if (!isPlainObject(exported)) {
		throw new ConfigError(`Config '${resolvedPath}' must default-export an object.`);
	}
	return exported;
}

async function loadJsonConfig(resolvedPath: string): Promise<Record<string, unknown>> {
	let text: string;
	try {
		text = await readFile(resolvedPath, 'utf8');
	} catch (err) {
		throw new ConfigError(`Cannot read config '${resolvedPath}': ${errorMessage(err)}`, { cause: err });
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(text.replace(/^\uFEFF/, ''));
	} catch (err) {
		throw new ConfigError(`Config '${resolvedPath}' is not valid JSON: ${errorMessage(err)}`, { cause: err });
	}
	if (!isPlainObject(parsed)) {
		throw new ConfigError(`Config '${resolvedPath}' must contain a JSON object.`);
	}
	return parsed;
}

function mergeConfig(base: Record<string, unknown>, override: Record<string, unknown>): Record<string, unknown> {
	const result: Record<string, unknown> = { ...base };
	for (const [key, value] of Object.entries(override)) {
		if (value === undefined) {
			continue;
		}
		const current = result[key];
		result[key] = isPlainObject(current) && isPlainObject(value)
			? mergeConfig(current, value)
			: value;
	}
	return result;
}

function normalizeConfig(merged: Record<string, unknown>): GatewayConfig {
	return {
		driver: normalizeDriver(merged.driver),
		host: readString(merged.host, '0.0.0.0', 'host'),
		port: readPort(merged.port, 8080, 'port'),
		publicUrl: readOptionalString(merged.publicUrl, 'publicUrl'),
		authzUrl: readOptionalString(merged.authzUrl, 'authzUrl'),
		authzToken: readOptionalString(merged.authzToken, 'authzToken'),
		authzTimeoutMs: readPositiveInt(merged.authzTimeoutMs, 3_000, 'authzTimeoutMs'),
		sessionTtlSeconds: readNonNegativeInt(merged.sessionTtlSeconds, 86_400, 'sessionTtlSeconds'),
		wsHeartbeatIntervalMs: readPositiveInt(merged.wsHeartbeatIntervalMs, 30_000, 'wsHeartbeatIntervalMs'),
		reconnectionGraceTimeSeconds: readOptionalPositiveInt(merged.reconnectionGraceTimeSeconds, 'reconnectionGraceTimeSeconds'),
		dynamicPort: normalizeDynamicPort(merged.dynamicPort),
		targetPort: readPort(merged.targetPort, 33701, 'targetPort'),
		prepareCommand: readOptionalString(merged.prepareCommand, 'prepareCommand'),
		readyTimeoutMs: readPositiveInt(merged.readyTimeoutMs, 30_000, 'readyTimeoutMs'),
		serverDownloadUrlTemplate: readString(merged.serverDownloadUrlTemplate, DEFAULT_SERVER_DOWNLOAD_URL_TEMPLATE, 'serverDownloadUrlTemplate'),
		serverCacheDir: readString(merged.serverCacheDir, path.join(os.tmpdir(), 'remote-ws-tunnels-servers'), 'serverCacheDir'),
		serverDownloadTimeoutMs: readPositiveInt(merged.serverDownloadTimeoutMs, 600_000, 'serverDownloadTimeoutMs'),
		serverInstallDir: readString(merged.serverInstallDir, '$HOME/.vscode-server', 'serverInstallDir'),
	};
}

function normalizeDynamicPort(value: unknown): DynamicPortRange {
	if (value === undefined || value === null) {
		return { start: 10_000, end: 65_535 };
	}
	if (!isPlainObject(value)) {
		throw new ConfigError("'dynamicPort' must be an object with 'start' and 'end'.");
	}
	const start = readPort(value.start, 10_000, 'dynamicPort.start');
	const end = readPort(value.end, 65_535, 'dynamicPort.end');
	if (start > end) {
		throw new ConfigError("'dynamicPort.start' must not exceed 'dynamicPort.end'.");
	}
	return { start, end };
}

function normalizeDriver(value: unknown): DriverSelection {
	if (typeof value === 'string') {
		const kind = toBuiltinKind(value);
		if (kind) {
			return { kind, configs: cloneDriverConfigs() };
		}
		throw new ConfigError("'driver' as a string must be 'auto', 'docker', or 'kubernetes'; use an object with 'path' for a custom driver.");
	}
	if (!isPlainObject(value)) {
		throw new ConfigError("'driver' must be a string or an object.");
	}

	const rawKind = readString(value.kind, 'auto', 'driver.kind');
	const builtinKind = toBuiltinKind(rawKind);
	const kind = builtinKind ?? rawKind;
	for (const key of Object.keys(value)) {
		if (key !== 'kind' && key !== 'path' && key !== 'configs') {
			throw new ConfigError(`Unknown driver field '${key}'; expected 'kind', 'path', or 'configs'.`);
		}
	}

	const rawConfigs = value.configs;
	if (rawConfigs !== undefined && !isPlainObject(rawConfigs)) {
		throw new ConfigError("'driver.configs' must be an object of driver sections.");
	}
	const configs: Record<string, Record<string, unknown>> = {};
	for (const [configKind, config] of Object.entries(rawConfigs ?? {})) {
		if (!isPlainObject(config)) {
			throw new ConfigError(`'driver.configs.${configKind}' must be an object.`);
		}
		configs[configKind] = config;
	}

	if (builtinKind) {
		return { kind, configs };
	}
	const customPath = readOptionalString(value.path, 'driver.path');
	if (!customPath) {
		throw new ConfigError("'driver.path' is required for a custom driver kind.");
	}
	return { kind, path: customPath, configs };
}

function toBuiltinKind(value: string): 'auto' | 'docker' | 'kubernetes' | undefined {
	const kind = value.trim().toLowerCase();
	return kind === 'auto' || kind === 'docker' || kind === 'kubernetes' ? kind : undefined;
}

function cloneDriverConfigs(): Record<string, Record<string, unknown>> {
	return Object.fromEntries(Object.entries(DEFAULT_DRIVER_CONFIGS).map(([kind, config]) => [kind, { ...config }]));
}

function readString(value: unknown, fallback: string, name: string): string {
	if (value === undefined || value === null) {
		return fallback;
	}
	if (typeof value !== 'string') {
		throw new ConfigError(`'${name}' must be a string.`);
	}
	const trimmed = value.trim();
	if (!trimmed) {
		throw new ConfigError(`'${name}' must not be empty.`);
	}
	return trimmed;
}

function readOptionalString(value: unknown, name: string): string | undefined {
	if (value === undefined || value === null) {
		return undefined;
	}
	if (typeof value !== 'string') {
		throw new ConfigError(`'${name}' must be a string.`);
	}
	const trimmed = value.trim();
	return trimmed || undefined;
}

function readPositiveInt(value: unknown, fallback: number, name: string): number {
	if (value === undefined || value === null) {
		return fallback;
	}
	if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
		throw new ConfigError(`'${name}' must be a positive integer.`);
	}
	return value;
}

function readNonNegativeInt(value: unknown, fallback: number, name: string): number {
	if (value === undefined || value === null) {
		return fallback;
	}
	if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
		throw new ConfigError(`'${name}' must be a non-negative integer.`);
	}
	return value;
}

function readOptionalPositiveInt(value: unknown, name: string): number | undefined {
	if (value === undefined || value === null) {
		return undefined;
	}
	if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
		throw new ConfigError(`'${name}' must be a positive integer.`);
	}
	return value;
}

function readPort(value: unknown, fallback: number, name: string): number {
	const port = readPositiveInt(value, fallback, name);
	if (port > 65535) {
		throw new ConfigError(`'${name}' must be between 1 and 65535.`);
	}
	return port;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
