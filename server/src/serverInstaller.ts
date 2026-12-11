import { createReadStream, createWriteStream, promises as fs } from 'node:fs';
import * as http from 'node:http';
import * as https from 'node:https';
import * as path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { randomBytes } from 'node:crypto';
import type { GatewayConfig } from './config';
import type { TargetContainer } from './drivers/types';

type Log = (message: string, ...args: unknown[]) => void;

interface PlatformInfo {
	readonly platform: 'linux' | 'alpine';
	readonly arch: 'x64' | 'arm64' | 'armhf';
}

export interface ServerStartOptions {
	readonly commit: string;
	readonly quality: string;
	readonly connectionToken: string;
	readonly sessionId: string;
	readonly subject: string;
	readonly uri: string;
	readonly controlFile: string;
	readonly portStart: number;
	readonly portEnd: number;
	readonly reconnectionGraceTimeSeconds?: number;
}

export interface StartedServer {
	readonly port: number;
	readonly pid: number;
}

export interface ServerControl {
	readonly version: 1;
	readonly commit: string;
	readonly quality: string;
	readonly subject: string;
	readonly uri: string;
	readonly sessionId: string;
	readonly port: number;
	readonly token: string;
	readonly pid: number;
	readonly startedAt: string;
}

export class ServerInstaller {
	constructor(
		private readonly config: GatewayConfig,
		private readonly log: Log,
	) { }

	controlFile(keyHash: string): string {
		return path.posix.join(this.config.serverInstallDir, '.rwt', `${keyHash}.json`);
	}

	async ensureServer(container: TargetContainer, options: ServerStartOptions): Promise<StartedServer> {
		const platform = await this.detectPlatform(container);
		if (!(await this.isInstalled(container, options.commit))) {
			const url = this.buildDownloadUrl(options.commit, options.quality, platform);
			this.log(`installing VS Code Server ${options.commit} (${platform.platform}-${platform.arch}) on ${container.name}`);
			const tarball = await this.download(url, options.commit, options.quality, platform);
			await this.install(container, options.commit, tarball);
		}
		return this.start(container, options);
	}

	async loadControl(container: TargetContainer, controlFile: string): Promise<ServerControl | undefined> {
		const result = await container.exec(['sh', '-c', `cat "${controlFile}" 2>/dev/null`]);
		if (result.exitCode !== 0 || !result.stdout.trim()) {
			return undefined;
		}
		try {
			return parseControl(JSON.parse(result.stdout) as unknown);
		} catch {
			return undefined;
		}
	}

	async isPidAlive(container: TargetContainer, pid: number): Promise<boolean> {
		if (!Number.isInteger(pid) || pid <= 0) {
			return false;
		}
		const script = [
			`kill -0 ${pid} 2>/dev/null || exit 1`,
			`if [ -r /proc/${pid}/status ] && grep -Eq '^State:[[:space:]]*Z' /proc/${pid}/status; then exit 1; fi`,
			'exit 0',
		].join('\n');
		const result = await container.exec(['sh', '-c', script]);
		return result.exitCode === 0;
	}

	async stopServer(container: TargetContainer, controlFile: string, pid: number | undefined): Promise<void> {
		const safePid = typeof pid === 'number' && Number.isInteger(pid) && pid > 0 ? pid : 0;
		const script = [
			'set +e',
			`if [ ${safePid} -gt 0 ]; then kill ${safePid} 2>/dev/null; fi`,
			`rm -f "${controlFile}"`,
		].join('\n');
		const result = await container.exec(['sh', '-c', script]);
		if (result.exitCode !== 0) {
			throw new Error(`failed to stop target server: ${result.stderr.trim() || result.stdout.trim()}`);
		}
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

	private async start(container: TargetContainer, options: ServerStartOptions): Promise<StartedServer> {
		const base = this.config.serverInstallDir;
		const logPath = path.posix.join(base, 'logs', `${options.sessionId}.log`);
		const pidPath = path.posix.join(base, '.rwt', `${options.sessionId}.pid`);
		const portFlag = options.portStart === options.portEnd
			? String(options.portStart)
			: `${options.portStart}-${options.portEnd}`;
		const graceFlag = options.reconnectionGraceTimeSeconds !== undefined
			? `--reconnection-grace-time=${options.reconnectionGraceTimeSeconds} `
			: '';
		const script = [
			'set -e',
			`base="${base}"`,
			`install="$base/bin/${options.commit}"`,
			`data="$base/data/${options.sessionId}"`,
			'extensions="$base/extensions"',
			'logs="$base/logs"',
			'controlDir="$base/.rwt"',
			'mkdir -p "$data" "$extensions" "$logs" "$controlDir"',
			`printf '%s' '${options.connectionToken}' > "$data/connection-token"`,
			'chmod 700 "$data"',
			'chmod 600 "$data/connection-token"',
			`rm -f "${logPath}"`,
			`rm -f "${options.controlFile}"`,
			'cd "$install"',
			`nohup ./bin/code-server --start-server --host=0.0.0.0 --port=${portFlag} --connection-token-file="$data/connection-token" --accept-server-license-terms --telemetry-level=off --enable-remote-auto-shutdown ${graceFlag}--server-data-dir="$data" --extensions-dir="$extensions" >"${logPath}" 2>&1 &`,
			`echo $! > "${pidPath}"`,
		].join('\n');

		const result = await container.exec(['sh', '-c', script]);
		if (result.exitCode !== 0) {
			throw new Error(`server start failed with exit code ${result.exitCode}: ${result.stderr.trim().slice(-500) || result.stdout.trim().slice(-500)}`);
		}

		const attempts = Math.max(1, Math.ceil(this.config.readyTimeoutMs / 200));
		const waitScript = [
			'i=0',
			`while [ "$i" -lt ${attempts} ]; do`,
			`  line=$(grep -a -E 'Extension host agent listening on [0-9]+' "${logPath}" 2>/dev/null | tail -n 1)`,
			'  if [ -n "$line" ]; then printf \'%s\\n\' "$line"; exit 0; fi',
			'  i=$((i+1))',
			'  sleep 0.2',
			'done',
			'exit 1',
		].join('\n');
		const waitResult = await container.exec(['sh', '-c', waitScript]);
		const portMatch = /Extension host agent listening on (\d+)/.exec(waitResult.stdout);
		if (waitResult.exitCode !== 0 || !portMatch) {
			const log = await this.readLog(container, options.sessionId).catch(() => '');
			throw new Error(`server did not start: ${waitResult.stderr.trim() || waitResult.stdout.trim() || 'timeout'}\nserver log:\n${log.slice(-2000)}`);
		}
		const port = Number(portMatch[1]);

		const pidResult = await container.exec(['sh', '-c', `cat "${pidPath}" 2>/dev/null`]);
		const pid = Number.parseInt(pidResult.stdout.trim(), 10);
		if (!Number.isInteger(pid) || pid <= 0) {
			throw new Error(`server started without a valid pid (${pidResult.stdout.trim() || 'empty'})`);
		}

		const control: ServerControl = {
			version: 1,
			commit: options.commit,
			quality: options.quality,
			subject: options.subject,
			uri: options.uri,
			sessionId: options.sessionId,
			port,
			token: options.connectionToken,
			pid,
			startedAt: new Date().toISOString(),
		};
		try {
			await this.writeControlFile(container, options.controlFile, control);
		} catch (err) {
			await container.exec(['sh', '-c', `kill ${pid} 2>/dev/null || true; rm -f "${pidPath}" 2>/dev/null || true`]).catch(() => undefined);
			throw err;
		}
		await container.exec(['sh', '-c', `rm -f "${pidPath}" 2>/dev/null || true`]).catch(() => undefined);
		return { port, pid };
	}

	private async writeControlFile(container: TargetContainer, controlFile: string, control: ServerControl): Promise<void> {
		const dir = path.posix.dirname(controlFile);
		const tmp = `${controlFile}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
		const script = [
			'set -e',
			`mkdir -p "${dir}"`,
			`chmod 700 "${dir}"`,
			'umask 077',
			`cat > "${tmp}"`,
			`chmod 600 "${tmp}"`,
			`mv "${tmp}" "${controlFile}"`,
		].join('\n');
		const result = await container.exec(['sh', '-c', script], {
			stdin: Readable.from([Buffer.from(JSON.stringify(control), 'utf8')]),
		});
		if (result.exitCode !== 0) {
			throw new Error(`failed to write server control file: ${result.stderr.trim().slice(-500) || result.stdout.trim().slice(-500)}`);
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

function parseControl(value: unknown): ServerControl | undefined {
	if (!isRecord(value) || value.version !== 1) {
		return undefined;
	}
	const commit = readControlString(value.commit);
	const quality = readControlString(value.quality);
	const subject = readControlString(value.subject);
	const uri = readControlString(value.uri);
	const sessionId = readControlString(value.sessionId);
	const token = readControlString(value.token);
	const startedAt = readControlString(value.startedAt);
	const port = value.port;
	const pid = value.pid;
	if (!commit || !quality || !subject || !uri || !sessionId || !token || !startedAt) {
		return undefined;
	}
	if (typeof port !== 'number' || !Number.isInteger(port) || port <= 0 || port > 65535) {
		return undefined;
	}
	if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) {
		return undefined;
	}
	return { version: 1, commit, quality, subject, uri, sessionId, port, token, pid, startedAt };
}

function readControlString(value: unknown): string | undefined {
	if (typeof value !== 'string') {
		return undefined;
	}
	const trimmed = value.trim();
	return trimmed || undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}
