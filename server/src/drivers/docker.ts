import Docker from 'dockerode';
import type { ContainerDriver, ExecOptions, ExecResult, TargetContainer, TargetEndpoint } from './types';

type DockerContainer = Docker.Container;
type DockerContainerInfo = Docker.ContainerInspectInfo;

class DockerTargetContainer implements TargetContainer {
	constructor(
		readonly uri: string,
		readonly name: string,
		readonly address: string,
		private readonly container: DockerContainer,
		private readonly image: string | undefined,
		private readonly imageId: string | undefined,
		private readonly labels: Record<string, string>,
	) { }

	describe(): Record<string, unknown> {
		return {
			name: this.name,
			image: this.image,
			imageId: this.imageId,
			labels: this.labels,
		};
	}

	async exec(command: string[], options: ExecOptions = {}): Promise<ExecResult> {
		const exec = await this.container.exec({
			Cmd: command,
			AttachStdout: true,
			AttachStderr: true,
			AttachStdin: Boolean(options.stdin),
			Env: options.env ? Object.entries(options.env).map(([key, value]) => `${key}=${value}`) : undefined,
		});
		const stream = await exec.start({ hijack: true, stdin: Boolean(options.stdin) });
		const stdout: Buffer[] = [];
		const stderr: Buffer[] = [];
		let pending = Buffer.alloc(0);
		stream.on('data', (chunk: Buffer) => {
			pending = pending.length === 0 ? Buffer.from(chunk) : Buffer.concat([pending, chunk]);
			while (pending.length >= 8) {
				const streamType = pending[0];
				const size = pending.readUInt32BE(4);
				if (pending.length < 8 + size) {
					break;
				}
				const payload = pending.subarray(8, 8 + size);
				if (streamType === 2) {
					stderr.push(payload);
				} else if (streamType === 1) {
					stdout.push(payload);
				}
				pending = pending.subarray(8 + size);
			}
		});
		const finished = new Promise<void>((resolve, reject) => {
			stream.once('end', resolve);
			stream.once('close', resolve);
			stream.once('error', reject);
		});
		if (options.stdin) {
			options.stdin.pipe(stream);
		}
		await finished;
		if (pending.length > 0) {
			stdout.push(pending);
		}

		let info = await exec.inspect();
		for (let attempt = 0; attempt < 20 && info.ExitCode === null; attempt++) {
			await delay(100);
			info = await exec.inspect();
		}
		return {
			exitCode: info.ExitCode ?? -1,
			stdout: Buffer.concat(stdout).toString('utf8'),
			stderr: Buffer.concat(stderr).toString('utf8'),
		};
	}
}

// Entry point of the separately bundled `docker` driver module. `options` is
// the `driver` config object without `kind`, passed through unchanged.
export function create(options: Readonly<Record<string, unknown>>): ContainerDriver {
	const socket = options.socket;
	const socketPath = typeof socket === 'string' && socket.trim() ? socket.trim() : '/var/run/docker.sock';
	return new DockerDriver(socketPath);
}

export class DockerDriver implements ContainerDriver {
	readonly kind = 'docker' as const;
	private readonly docker: Docker;

	constructor(socketPath: string) {
		this.docker = new Docker({ socketPath });
	}

	async isAvailable(): Promise<boolean> {
		try {
			await this.docker.ping();
			return true;
		} catch {
			return false;
		}
	}

	async resolve(target: string): Promise<TargetContainer> {
		const value = target.trim();
		if (!value) {
			throw new Error('target must not be empty');
		}

		let container = this.docker.getContainer(value);
		let info: DockerContainerInfo;
		try {
			info = await container.inspect();
		} catch (err) {
			if (!isNotFound(err)) {
				throw err;
			}
			const found = await this.findByAddress(stripPort(value));
			if (!found) {
				throw new Error(`No Docker container found for target '${value}'.`, { cause: err });
			}
			container = found.container;
			info = found.info;
		}

		const address = pickAddress(info);
		const name = info.Name.replace(/^\//, '') || info.Id;
		return new DockerTargetContainer(
			`docker://${info.Id}`,
			name,
			address,
			container,
			info.Config?.Image,
			info.Image,
			info.Config?.Labels ?? {},
		);
	}

	async connect(uri: string): Promise<TargetEndpoint> {
		const id = parseDockerUri(uri);
		let info: DockerContainerInfo;
		try {
			info = await this.docker.getContainer(id).inspect();
		} catch (err) {
			if (isNotFound(err)) {
				throw new Error(`Docker container '${id}' no longer exists.`, { cause: err });
			}
			throw err;
		}
		if (!info.State?.Running) {
			throw new Error(`Docker container '${id}' is not running.`);
		}
		return { uri, address: pickAddress(info) };
	}

	private async findByAddress(address: string): Promise<{ container: DockerContainer; info: DockerContainerInfo } | undefined> {
		const containers = await this.docker.listContainers({ all: true });
		for (const summary of containers) {
			const container = this.docker.getContainer(summary.Id);
			const info = await container.inspect();
			const matches = Object.values(info.NetworkSettings?.Networks ?? {})
				.some(network => network.IPAddress === address);
			if (matches) {
				return { container, info };
			}
		}
		return undefined;
	}
}

function pickAddress(info: DockerContainerInfo): string {
	for (const network of Object.values(info.NetworkSettings?.Networks ?? {})) {
		if (network.IPAddress) {
			return network.IPAddress;
		}
	}
	throw new Error(`Container '${info.Name}' has no reachable Docker network address.`);
}

function stripPort(value: string): string {
	if (value.startsWith('[')) {
		const end = value.indexOf(']');
		return end === -1 ? value : value.slice(1, end);
	}
	const first = value.indexOf(':');
	const last = value.lastIndexOf(':');
	return first !== -1 && first === last ? value.slice(0, first) : value;
}

function parseDockerUri(uri: string): string {
	let parsed: URL;
	try {
		parsed = new URL(uri);
	} catch {
		throw new Error(`Invalid Docker uri '${uri}'.`);
	}
	if (parsed.protocol !== 'docker:' || !parsed.hostname) {
		throw new Error(`Invalid Docker uri '${uri}'.`);
	}
	return parsed.hostname;
}

function isNotFound(error: unknown): boolean {
	return typeof error === 'object'
		&& error !== null
		&& 'statusCode' in error
		&& (error as { statusCode?: number }).statusCode === 404;
}

function delay(ms: number): Promise<void> {
	return new Promise(resolve => setTimeout(resolve, ms));
}
