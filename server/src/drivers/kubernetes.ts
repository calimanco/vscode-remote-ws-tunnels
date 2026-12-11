import * as fs from 'node:fs';
import { PassThrough } from 'node:stream';
import type * as k8sTypes from '@kubernetes/client-node' with { 'resolution-mode': 'import' };
import type { ContainerDriver, ExecOptions, ExecResult, KubernetesDriverOptions, TargetContainer, TargetEndpoint } from './types';

type Log = (message: string, ...args: unknown[]) => void;
type K8sModule = typeof k8sTypes;
type KubeConfig = k8sTypes.KubeConfig;
type CoreV1Api = k8sTypes.CoreV1Api;
type V1Pod = k8sTypes.V1Pod;
type V1Status = k8sTypes.V1Status;

interface K8sClient {
	readonly k8s: K8sModule;
	readonly kc: KubeConfig;
	readonly core: CoreV1Api;
}

// Entry point of the separately bundled `kubernetes` driver module. `options`
// is the `driver` config object without `kind`, passed through unchanged.
export function create(options: Readonly<Record<string, unknown>>, log: Log): ContainerDriver {
	return new KubernetesDriver(readKubernetesOptions(options), log);
}

function readKubernetesOptions(options: Readonly<Record<string, unknown>>): KubernetesDriverOptions {
	const rawNamespaces = options.namespaces;
	if (rawNamespaces !== undefined && !Array.isArray(rawNamespaces)) {
		throw new Error("'driver.namespaces' must be an array of strings.");
	}
	const namespaces = (rawNamespaces ?? []).map((value: unknown, index: number) => {
		if (typeof value !== 'string' || !value.trim()) {
			throw new Error(`'driver.namespaces[${index}]' must be a non-empty string.`);
		}
		return value.trim();
	});

	return {
		namespaces,
		container: readSectionString(options.container, 'driver.container'),
		context: readSectionString(options.context, 'driver.context'),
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

export class KubernetesDriver implements ContainerDriver {
	readonly kind = 'kubernetes' as const;
	private clientPromise: Promise<K8sClient> | undefined;

	constructor(
		private readonly options: KubernetesDriverOptions,
		private readonly log: Log,
	) { }

	async isAvailable(): Promise<boolean> {
		try {
			await this.listPods(1);
			return true;
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			this.log(`kubernetes driver unavailable: ${message}`);
			return false;
		}
	}

	async resolve(target: string): Promise<TargetContainer> {
		const host = stripPort(target.trim());
		if (!host) {
			throw new Error('target must not be empty');
		}

		const client = await this.getClient();
		const pods = await this.listPods(500, client.core);
		const pod = pods.find(candidate => matchesPod(candidate, host));
		if (!pod) {
			throw new Error(`No Kubernetes pod found for target '${target}'.`);
		}

		const namespace = pod.metadata?.namespace;
		const podName = pod.metadata?.name;
		if (!namespace || !podName) {
			throw new Error(`Pod for target '${target}' is missing metadata.`);
		}
		const containerName = this.selectContainer(pod, target);
		const address = pod.status?.podIP
			?? pod.status?.podIPs?.map(ip => ip.ip).find((ip): ip is string => Boolean(ip));
		if (!address) {
			throw new Error(`Pod '${namespace}/${podName}' has no IP address.`);
		}
		const podUid = pod.metadata?.uid;
		if (!podUid) {
			throw new Error(`Pod '${namespace}/${podName}' has no UID.`);
		}
		const image = pod.spec?.containers?.find(container => container.name === containerName)?.image;
		const labels = pod.metadata?.labels ?? {};
		return new KubernetesTargetContainer(client, namespace, podName, containerName, podUid, address, image, labels);
	}

	async connect(uri: string): Promise<TargetEndpoint> {
		const { namespace, podUid, container } = parseKubernetesUri(uri);
		if (this.options.namespaces.length > 0 && !this.options.namespaces.includes(namespace)) {
			throw new Error(`Namespace '${namespace}' is outside K8S_NAMESPACES.`);
		}

		const client = await this.getClient();
		const list = await client.core.listNamespacedPod({ namespace, limit: 500 });
		const pod = (list.items ?? []).find(candidate => candidate.metadata?.uid === podUid);
		if (!pod) {
			throw new Error(`Pod '${namespace}/${podUid}' no longer exists.`);
		}
		const podName = pod.metadata?.name ?? podUid;
		if (pod.metadata?.deletionTimestamp) {
			throw new Error(`Pod '${namespace}/${podName}' is terminating.`);
		}
		if (pod.status?.phase && pod.status.phase !== 'Running') {
			throw new Error(`Pod '${namespace}/${podName}' is ${pod.status.phase}.`);
		}
		if (!(pod.spec?.containers ?? []).some(item => item.name === container)) {
			throw new Error(`Pod '${namespace}/${podName}' has no container '${container}'.`);
		}
		const address = pod.status?.podIP
			?? pod.status?.podIPs?.map(ip => ip.ip).find((ip): ip is string => Boolean(ip));
		if (!address) {
			throw new Error(`Pod '${namespace}/${podName}' has no IP address.`);
		}
		return { uri, address };
	}

	private async getClient(): Promise<K8sClient> {
		if (!this.clientPromise) {
			this.clientPromise = this.createClient();
		}
		return this.clientPromise;
	}

	private async createClient(): Promise<K8sClient> {
		const k8s = await import('@kubernetes/client-node');
		const kc = new k8s.KubeConfig();
		if (fs.existsSync('/var/run/secrets/kubernetes.io/serviceaccount/token')) {
			kc.loadFromCluster();
		} else {
			kc.loadFromDefault();
		}
		if (this.options.context) {
			kc.setCurrentContext(this.options.context);
		}
		const core = kc.makeApiClient(k8s.CoreV1Api);
		return { k8s, kc, core };
	}

	private async listPods(limit: number, core?: CoreV1Api): Promise<V1Pod[]> {
		const api = core ?? (await this.getClient()).core;
		if (this.options.namespaces.length > 0) {
			const lists = await Promise.all(
				this.options.namespaces.map(namespace => api.listNamespacedPod({ namespace, limit })),
			);
			return lists.flatMap(list => list.items ?? []);
		}
		const list = await api.listPodForAllNamespaces({ limit });
		return list.items ?? [];
	}

	private selectContainer(pod: V1Pod, target: string): string {
		const names = (pod.spec?.containers ?? [])
			.map(container => container.name)
			.filter((name): name is string => Boolean(name));
		if (this.options.container) {
			if (!names.includes(this.options.container)) {
				throw new Error(`Pod for target '${target}' has no container '${this.options.container}'. Available: ${names.join(', ') || '(none)'}`);
			}
			return this.options.container;
		}
		if (names.length === 1) {
			return names[0];
		}
		throw new Error(`Pod for target '${target}' has multiple containers (${names.join(', ') || '(none)'}); set K8S_CONTAINER.`);
	}
}

class KubernetesTargetContainer implements TargetContainer {
	readonly uri: string;
	readonly name: string;

	constructor(
		private readonly client: K8sClient,
		private readonly namespace: string,
		private readonly podName: string,
		private readonly containerName: string,
		private readonly podUid: string,
		readonly address: string,
		private readonly image: string | undefined,
		private readonly labels: Record<string, string>,
	) {
		this.uri = `kubernetes://${namespace}/${podUid}/${containerName}`;
		this.name = `${namespace}/${podName}`;
	}

	describe(): Record<string, unknown> {
		return {
			namespace: this.namespace,
			pod: this.podName,
			podUid: this.podUid,
			container: this.containerName,
			image: this.image,
			labels: this.labels,
		};
	}

	async exec(command: string[], options: ExecOptions = {}): Promise<ExecResult> {
		const stdout = new PassThrough();
		const stderr = new PassThrough();
		const stdoutChunks: Buffer[] = [];
		const stderrChunks: Buffer[] = [];
		stdout.on('data', (chunk: Buffer) => stdoutChunks.push(Buffer.from(chunk)));
		stderr.on('data', (chunk: Buffer) => stderrChunks.push(Buffer.from(chunk)));

		const execCommand = options.env
			? ['env', ...Object.entries(options.env).map(([key, value]) => `${key}=${value}`), ...command]
			: command;

		let resolveStatus!: (status: V1Status | undefined) => void;
		const statusPromise = new Promise<V1Status | undefined>(resolve => {
			resolveStatus = resolve;
		});

		const exec = new this.client.k8s.Exec(this.client.kc);
		const webSocket = await exec.exec(
			this.namespace,
			this.podName,
			this.containerName,
			execCommand,
			stdout,
			stderr,
			options.stdin ?? null,
			false,
			status => resolveStatus(status),
		);
		webSocket.once('close', () => resolveStatus(undefined));
		webSocket.once('error', () => resolveStatus(undefined));

		const status = await statusPromise;
		return {
			exitCode: exitCodeFromStatus(status),
			stdout: Buffer.concat(stdoutChunks).toString('utf8'),
			stderr: Buffer.concat(stderrChunks).toString('utf8'),
		};
	}
}

function matchesPod(pod: V1Pod, host: string): boolean {
	if (pod.metadata?.name === host) {
		return true;
	}
	if (pod.status?.podIP === host) {
		return true;
	}
	return (pod.status?.podIPs ?? []).some(ip => ip.ip === host);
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

function parseKubernetesUri(uri: string): { namespace: string; podUid: string; container: string } {
	let parsed: URL;
	try {
		parsed = new URL(uri);
	} catch {
		throw new Error(`Invalid Kubernetes uri '${uri}'.`);
	}
	const parts = parsed.pathname.split('/').filter(Boolean).map(part => decodeURIComponent(part));
	if (parsed.protocol !== 'kubernetes:' || !parsed.hostname || parts.length !== 2) {
		throw new Error(`Invalid Kubernetes uri '${uri}'.`);
	}
	return { namespace: parsed.hostname, podUid: parts[0], container: parts[1] };
}

function exitCodeFromStatus(status: V1Status | undefined): number {
	if (!status) {
		return -1;
	}
	const cause = status.details?.causes?.find(entry => entry.reason === 'ExitCode');
	const parsed = cause?.message ? Number.parseInt(cause.message, 10) : Number.NaN;
	if (Number.isFinite(parsed)) {
		return parsed;
	}
	return status.status === 'Success' ? 0 : -1;
}
