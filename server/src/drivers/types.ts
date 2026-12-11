import type { Readable } from 'node:stream';

export interface ExecOptions {
	env?: Record<string, string>;
	stdin?: Readable;
}

export interface ExecResult {
	exitCode: number;
	stdout: string;
	stderr: string;
}

export interface TargetContainer {
	readonly uri: string;
	readonly name: string;
	readonly address: string;
	describe?(): Record<string, unknown> | null;
	exec(command: string[], options?: ExecOptions): Promise<ExecResult>;
}

export interface TargetEndpoint {
	readonly uri: string;
	readonly address: string;
}

export interface KubernetesDriverOptions {
	readonly namespaces: string[];
	readonly container: string | undefined;
	readonly context: string | undefined;
}

export interface ContainerDriver {
	readonly kind: string;
	isAvailable?(): Promise<boolean>;
	resolve(target: string): Promise<TargetContainer>;
	connect(uri: string): Promise<TargetEndpoint>;
}

export type DriverLog = (message: string, ...args: unknown[]) => void;

/** The `driver` config object without `kind`, forwarded unchanged. */
export type DriverOptions = Readonly<Record<string, unknown>>;

/** Expected export of a driver module; `create` receives the driver options. */
export interface ContainerDriverModule {
	create(options: DriverOptions, log: DriverLog): ContainerDriver | Promise<ContainerDriver>;
}
