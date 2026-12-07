import { createRequire } from 'node:module';
import { isAbsolute, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { GatewayConfig } from '../config';
import { DockerDriver } from './docker';
import { KubernetesDriver } from './kubernetes';
import type { ContainerDriver, KubernetesDriverOptions } from './types';

type Log = (message: string, ...args: unknown[]) => void;

const requireFromHere = createRequire(__filename);

export async function createDriver(config: GatewayConfig, log: Log): Promise<ContainerDriver> {
	const selection = config.driver;

	if (selection.kind !== 'auto' && selection.kind !== 'docker' && selection.kind !== 'kubernetes') {
		return loadCustomDriver(selection.path ?? '', config, log);
	}
	if (selection.kind === 'docker') {
		log('driver: docker (explicit)');
		return new DockerDriver(readDockerSocket(config));
	}
	if (selection.kind === 'kubernetes') {
		log('driver: kubernetes (explicit)');
		return new KubernetesDriver(readKubernetesOptions(config), log);
	}

	log('driver: auto-detect');
	const docker = new DockerDriver(readDockerSocket(config));
	if (await isAvailable(docker, log)) {
		log('driver: docker (auto-detected)');
		return docker;
	}

	const kubernetes = new KubernetesDriver(readKubernetesOptions(config), log);
	if (await isAvailable(kubernetes, log)) {
		log('driver: kubernetes (auto-detected)');
		return kubernetes;
	}

	throw new Error("No container driver available. Set driver.kind to 'docker' or 'kubernetes', or configure a custom driver path.");
}

function readDockerSocket(config: GatewayConfig): string {
	const section = config.driver.configs.docker;
	const socket = section?.socket;
	return typeof socket === 'string' && socket.trim() ? socket.trim() : '/var/run/docker.sock';
}

function readKubernetesOptions(config: GatewayConfig): KubernetesDriverOptions {
	const section = config.driver.configs.kubernetes ?? {};
	const rawNamespaces = section.namespaces;
	if (rawNamespaces !== undefined && !Array.isArray(rawNamespaces)) {
		throw new Error("'driver.kubernetes.namespaces' must be an array of strings.");
	}
	const namespaces = (rawNamespaces ?? []).map((value, index) => {
		if (typeof value !== 'string' || !value.trim()) {
			throw new Error(`'driver.kubernetes.namespaces[${index}]' must be a non-empty string.`);
		}
		return value.trim();
	});

	return {
		namespaces,
		container: readSectionString(section.container, 'driver.kubernetes.container'),
		context: readSectionString(section.context, 'driver.kubernetes.context'),
	};
}

function readSectionString(value: unknown, name: string): string | undefined {
	if (value === undefined || value === null) {
		return undefined;
	}
	if (typeof value !== 'string') {
		throw new Error(`'${name}' must be a string.`);
	}
	const trimmed = value.trim();
	return trimmed || undefined;
}

async function loadCustomDriver(driverPath: string, config: GatewayConfig, log: Log): Promise<ContainerDriver> {
	if (!driverPath.trim()) {
		throw new Error('Custom driver path is empty.');
	}
	const resolvedPath = isAbsolute(driverPath) ? driverPath : resolve(process.cwd(), driverPath);

	let loaded: unknown;
	try {
		loaded = requireFromHere(resolvedPath);
	} catch (err) {
		if (!isEsmRequireError(err)) {
			throw err;
		}
		loaded = await import(pathToFileURL(resolvedPath).href);
	}

	const exported = isObject(loaded) && 'default' in loaded ? loaded.default : loaded;
	const driver = await instantiateCustomDriver(exported, config, log);
	if (!isContainerDriver(driver)) {
		throw new Error(`Custom driver '${resolvedPath}' does not implement ContainerDriver (kind + resolve + connect).`);
	}
	log(`driver: custom '${driver.kind}' from ${resolvedPath}`);
	return driver;
}

async function instantiateCustomDriver(exported: unknown, config: GatewayConfig, log: Log): Promise<unknown> {
	if (typeof exported === 'function') {
		try {
			const instance = new (exported as new (config: GatewayConfig, log: Log) => unknown)(config, log);
			return await instance;
		} catch {
			try {
				return await (exported as (config: GatewayConfig, log: Log) => unknown)(config, log);
			} catch (factoryError) {
				throw new Error('Custom driver factory failed.', { cause: factoryError });
			}
		}
	}
	return exported;
}

function isContainerDriver(value: unknown): value is ContainerDriver {
	return isObject(value)
		&& typeof value.kind === 'string'
		&& typeof value.resolve === 'function'
		&& typeof value.connect === 'function';
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null;
}

function isEsmRequireError(error: unknown): boolean {
	if (!isObject(error)) {
		return false;
	}
	const code = error.code;
	const message = typeof error.message === 'string' ? error.message : '';
	return code === 'ERR_REQUIRE_ESM' || message.includes('require() of ES Module');
}

async function isAvailable(driver: ContainerDriver, log: Log): Promise<boolean> {
	if (!driver.isAvailable) {
		return true;
	}
	try {
		const available = await driver.isAvailable();
		if (!available) {
			log(`${driver.kind} driver is not available`);
		}
		return available;
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		log(`${driver.kind} driver availability check failed: ${message}`);
		return false;
	}
}
