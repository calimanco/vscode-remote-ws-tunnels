import os from 'node:os';
import path from 'node:path';

/**
 * Gateway default configuration reference.
 *
 * Source: server/default.config.mjs
 * The Docker image copies it to the package root as /app/default.config.mjs.
 *
 * Usage:
 *   dev:     node server/out/index.js --config server/default.config.mjs
 *   package: node server/out/index.js --config /app/default.config.mjs
 *
 * This file mirrors DEFAULT_CONFIG in server/src/config.ts.
 * The built-in defaults are merged first, then the file passed via
 * --config overrides them. Supported formats: .mjs, .js, .json.
 */
export default {
	driver: {
		// auto: probe Docker first, then Kubernetes.
		// Built-ins: auto | docker | kubernetes.
		// Any other value is a custom driver kind and requires `path`.
		kind: 'auto',

		// Driver-specific configuration, keyed by driver kind.
		configs: {
			docker: {
				// Docker Engine socket; intended for local/testing use.
				socket: '/var/run/docker.sock',
			},
			kubernetes: {
				// Empty array means all namespaces.
				// Set explicit namespaces in production to limit both resolve and connect(uri).
				namespaces: [],
				// Required only when the target Pod has multiple containers.
				container: undefined,
				// Only used with a local kubeconfig; in-cluster uses the ServiceAccount.
				context: undefined,
			},
			// Custom driver example (also set driver.kind and driver.path):
			// 'my-driver': { endpoint: '...', timeoutMs: 5000 },
		},

		// Custom driver module path, required when kind is not auto/docker/kubernetes:
		// path: './drivers/my-driver.mjs',
	},

	// HTTP listen address and port.
	host: '0.0.0.0',
	port: 8080,

	// External ws/wss URL returned in wsUrl.
	// Required behind Ingress/TLS; if omitted, inferred from Host and x-forwarded-proto.
	publicUrl: undefined,

	// External authorization webhook. If omitted, all targets are allowed (dev only).
	authzUrl: undefined,
	// Gateway-to-authz credential. The end user's token is never configured here;
	// it comes from the request Authorization header.
	// authzToken: process.env.AUTHZ_TOKEN,
	authzToken: undefined,
	// Timeout for the authz request; failures are closed (503).
	authzTimeoutMs: 3000,

	// First target-container port; up to 100 ports are scanned.
	targetPort: 33701,

	// Test hook: replaces the built-in VS Code Server installer.
	// Do not enable in production.
	prepareCommand: undefined,

	// How long to wait for the target server port to become reachable.
	readyTimeoutMs: 30000,

	// VS Code Server download template.
	// Placeholders: ${commit}, ${quality}, ${platform}, ${arch}.
	// Point this at an internal mirror when the cluster has no internet access.
	serverDownloadUrlTemplate: 'https://update.code.visualstudio.com/commit:${commit}/server-${platform}-${arch}/${quality}',

	// Gateway-side tarball cache; mount a persistent volume in Kubernetes.
	serverCacheDir: path.join(os.tmpdir(), 'remote-ws-tunnels-servers'),

	// Download timeout in milliseconds.
	serverDownloadTimeoutMs: 600000,

	// Installation root inside the target container.
	// $HOME is expanded by the target container's shell.
	serverInstallDir: '$HOME/.vscode-server',
};
