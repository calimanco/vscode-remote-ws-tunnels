import { createReadStream, createWriteStream, promises as fs } from 'node:fs';
import * as http from 'node:http';
import * as https from 'node:https';
import * as path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { randomBytes } from 'node:crypto';
import type { GatewayConfig } from './config';
import type { TargetContainer } from './drivers';

type Log = (message: string, ...args: unknown[]) => void;

interface PlatformInfo {
	readonly platform: 'linux' | 'alpine';
	readonly arch: 'x64' | 'arm64' | 'armhf';
}

export interface ServerStartOptions {
	readonly commit: string;
	readonly quality: string;
	readonly port: number;
	readonly connectionToken: string;
	readonly sessionId: string;
}

export class ServerInstaller {
	constructor(
		private readonly config: GatewayConfig,
		private readonly log: Log,
	) { }

	async ensureServer(container: TargetContainer, options: ServerStartOptions): Promise<void> {
		const platform = await this.detectPlatform(container);
		if (!(await this.isInstalled(container, options.commit))) {
			const url = this.buildDownloadUrl(options.commit, options.quality, platform);
			this.log(`installing VS Code Server ${options.commit} (${platform.platform}-${platform.arch}) on ${container.name}`);
			const tarball = await this.download(url, options.commit, options.quality, platform);
			await this.install(container, options.commit, tarball);
		}
		await this.start(container, options);
	}

	async readLog(container: TargetContainer, sessionId: string): Promise<string> {
		const base = this.config.serverInstallDir;
		const result = await container.exec(['sh', '-c', `tail -n 40 "${base}/logs/${sessionId}.log" 2>/dev/null || true`]);
		return result.stdout;
	}

	private async detectPlatform(container: TargetContainer): Promise<PlatformInfo> {
		const uname = await container.exec(['sh', '-c', 'uname -m']);
		if (uname.exitCode !== 0) {
			throw new Error(`cannot detect target architecture: ${uname.stderr.trim() || uname.stdout.trim()}`);
		}
		const arch = mapArch(uname.stdout.trim());
		const alpine = await container.exec(['sh', '-c', 'test -f /etc/alpine-release']);
		return { platform: alpine.exitCode === 0 ? 'alpine' : 'linux', arch };
	}

	private async isInstalled(container: TargetContainer, commit: string): Promise<boolean> {
		const base = this.config.serverInstallDir;
		const result = await container.exec(['sh', '-c', `test -x "${base}/bin/${commit}/bin/code-server"`]);
		return result.exitCode === 0;
	}

	private buildDownloadUrl(commit: string, quality: string, platform: PlatformInfo): string {
		const safeCommit = assertSafeSegment(commit, 'commit');
		const safeQuality = assertSafeSegment(quality, 'quality');
		return this.config.serverDownloadUrlTemplate
			.replaceAll('${commit}', safeCommit)
			.replaceAll('${quality}', safeQuality)
			.replaceAll('${platform}', platform.platform)
			.replaceAll('${arch}', platform.arch);
	}

	private async download(url: string, commit: string, quality: string, platform: PlatformInfo): Promise<string> {
		const fileName = `${commit}-${platform.platform}-${platform.arch}-${quality}.tar.gz`;
		const cachePath = path.join(this.config.serverCacheDir, fileName);
		try {
			const stat = await fs.stat(cachePath);
			if (stat.size > 0) {
				this.log(`using cached VS Code Server tarball ${cachePath}`);
				return cachePath;
			}
		} catch {
			// cache miss
		}

		await fs.mkdir(this.config.serverCacheDir, { recursive: true });
		const tempPath = `${cachePath}.part-${process.pid}-${randomBytes(4).toString('hex')}`;
		this.log(`downloading VS Code Server from ${url}`);
		try {
			await this.downloadToFile(url, tempPath);
			await fs.rename(tempPath, cachePath);
			return cachePath;
		} catch (err) {
			await fs.rm(tempPath, { force: true }).catch(() => undefined);
			throw err;
		}
	}

	private async downloadToFile(url: string, destination: string, redirects = 0): Promise<void> {
		if (redirects > 5) {
			throw new Error(`too many redirects downloading ${url}`);
		}
		const target = new URL(url);
		if (target.protocol !== 'http:' && target.protocol !== 'https:') {
			throw new Error(`unsupported download protocol '${target.protocol}'`);
		}

		await new Promise<void>((resolve, reject) => {
			const onResponse = (response: http.IncomingMessage) => {
				const status = response.statusCode ?? 0;
				const location = response.headers.location;
				if (status >= 300 && status < 400 && location) {
					response.resume();
					void this.downloadToFile(new URL(location, target).toString(), destination, redirects + 1)
						.then(resolve, reject);
					return;
				}
				if (status !== 200) {
					response.resume();
					reject(new Error(`download failed with HTTP ${status}: ${url}`));
					return;
				}
				void pipeline(response, createWriteStream(destination)).then(resolve, reject);
			};
			const headers = { 'user-agent': 'remote-ws-tunnels-gateway/0.1' };
			const request = target.protocol === 'https:'
				? https.get(target, { headers }, onResponse)
				: http.get(target, { headers }, onResponse);
			request.setTimeout(this.config.serverDownloadTimeoutMs, () => {
				request.destroy(new Error(`download timed out after ${this.config.serverDownloadTimeoutMs}ms`));
			});
			request.on('error', reject);
		});
	}

	private async install(container: TargetContainer, commit: string, tarballPath: string): Promise<void> {
		const base = this.config.serverInstallDir;
		const script = [
			'set -e',
			`base="${base}"`,
			`install="$base/bin/${commit}"`,
			`tmp="$base/bin/.${commit}.tmp.$$"`,
			'mkdir -p "$base/bin"',
			'rm -rf "$tmp"',
			'mkdir -p "$tmp"',
			'tar -xzf - --strip-components=1 -C "$tmp"',
			'test -x "$tmp/bin/code-server"',
			'rm -rf "$install"',
			'mv "$tmp" "$install"',
		].join('\n');

		const stream = createReadStream(tarballPath);
		try {
			const result = await container.exec(['sh', '-c', script], { stdin: stream });
			if (result.exitCode !== 0) {
				throw new Error(`server install failed with exit code ${result.exitCode}: ${result.stderr.trim().slice(-500) || result.stdout.trim().slice(-500)}`);
			}
		} finally {
			stream.destroy();
		}
	}

	private async start(container: TargetContainer, options: ServerStartOptions): Promise<void> {
		const base = this.config.serverInstallDir;
		const script = [
			'set -e',
			`base="${base}"`,
			`install="$base/bin/${options.commit}"`,
			`data="$base/data/${options.sessionId}"`,
			'extensions="$base/extensions"',
			'logs="$base/logs"',
			'mkdir -p "$data" "$extensions" "$logs"',
			`printf '%s' '${options.connectionToken}' > "$data/connection-token"`,
			'chmod 700 "$data"',
			'chmod 600 "$data/connection-token"',
			'cd "$install"',
			`nohup ./bin/code-server --start-server --host=0.0.0.0 --port=${options.port} --connection-token-file="$data/connection-token" --accept-server-license-terms --telemetry-level=off --server-data-dir="$data" --extensions-dir="$extensions" >"$logs/${options.sessionId}.log" 2>&1 &`,
		].join('\n');

		const result = await container.exec(['sh', '-c', script]);
		if (result.exitCode !== 0) {
			throw new Error(`server start failed with exit code ${result.exitCode}: ${result.stderr.trim().slice(-500) || result.stdout.trim().slice(-500)}`);
		}
	}
}

function mapArch(value: string): PlatformInfo['arch'] {
	switch (value) {
		case 'x86_64':
		case 'amd64':
			return 'x64';
		case 'aarch64':
		case 'arm64':
			return 'arm64';
		case 'armv7l':
		case 'armv7':
			return 'armhf';
		default:
			throw new Error(`unsupported target architecture '${value}'`);
	}
}

function assertSafeSegment(value: string, label: string): string {
	if (!/^[A-Za-z0-9._-]+$/.test(value) || value === '.' || value === '..') {
		throw new Error(`invalid ${label} '${value}'`);
	}
	return value;
}
