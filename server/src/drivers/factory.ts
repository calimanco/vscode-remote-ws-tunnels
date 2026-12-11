import { createRequire } from 'node:module';
import { isAbsolute, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { GatewayConfig } from '../config';
import type { ContainerDriver } from './types';

type Log = (message: string, ...args: unknown[]) => void;
type DriverOptions = Readonly<Record<string, unknown>>;
type DriverFactory = (options: DriverOptions, log: Log) => ContainerDriver | Promise<ContainerDriver>;

const requireFromHere = createRequire(__filename);

export async function createDriver(config: GatewayConfig, log: Log): Promise<ContainerDriver> {
	const modulePath = resolveDriverModulePath(config.driver.kind);
	const exported = await loadDriverModule(modulePath);
	const driver = await instantiateDriver(exported, config.driver.options, log);
	if (!isContainerDriver(driver)) {
		throw new Error(`Driver module '${modulePath}' does not implement ContainerDriver (kind + resolve + connect).`);
	}
	log(`driver: ${driver.kind} from ${modulePath}`);
	return driver;
}

function resolveDriverModulePath(driverPath: string): string {
	if (!driverPath.trim()) {
		throw new Error("'driver.kind' is empty.");
	}
	// Loaded configs already hold an absolute path; direct callers may pass a
	// path relative to the current working directory.
	return isAbsolute(driverPath) ? driverPath : resolve(driverPath);
}

async function loadDriverModule(modulePath: string): Promise<unknown> {
	try {
		return requireFromHere(modulePath);
	} catch (err) {
		if (!isEsmRequireError(err)) {
			throw err;
		}
		return await import(pathToFileURL(modulePath).href);
	}
}

async function instantiateDriver(exported: unknown, options: DriverOptions, log: Log): Promise<unknown> {
	const candidate = isObject(exported) && 'default' in exported ? exported.default : exported;
	if (isObject(candidate) && typeof candidate.create === 'function') {
		return await (candidate.create as DriverFactory)(options, log);
	}
	// Custom drivers may also export an instance, a class, or a factory function.
	return instantiateCustomDriver(candidate, options, log);
}

async function instantiateCustomDriver(exported: unknown, options: DriverOptions, log: Log): Promise<unknown> {
	if (typeof exported === 'function') {
		try {
			const instance = new (exported as new (options: DriverOptions, log: Log) => unknown)(options, log);
			return await instance;
		} catch {
			try {
				return await (exported as (options: DriverOptions, log: Log) => unknown)(options, log);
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
