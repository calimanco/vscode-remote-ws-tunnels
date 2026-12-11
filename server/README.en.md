# RWT Gateway

[English](README.en.md) | [简体中文](README.md)

Remote WS Tunnels gateway for connecting VS Code remote sessions to target
containers.

## Package contents

A release consists of a core archive plus one archive per driver. None of them
needs `npm ci`, and none contains `node_modules/` or `package.json`:

```text
rwt-gateway-bundled-<version>.tar.gz           # gateway core
  gateway.cjs
  default.config.mjs
  deploy/
  README.md
  README.en.md

rwt-gateway-driver-docker-<version>.tar.gz     # docker driver
  drivers/docker.cjs

rwt-gateway-driver-kubernetes-<version>.tar.gz # kubernetes driver
  drivers/kubernetes.cjs
```

## Requirements

- Node.js >= 24
- Kubernetes credentials when `driver.kind` points at the kubernetes driver

## Install

Extract the core, then overlay only the driver you need into it (driver
archives contain just `drivers/<name>.cjs`, without an extra versioned
directory):

```bash
tar -xzf rwt-gateway-bundled-<version>.tar.gz
tar -xzf rwt-gateway-driver-kubernetes-<version>.tar.gz -C rwt-gateway-bundled-<version>
cd rwt-gateway-bundled-<version>
node gateway.cjs --config ./gateway.config.mjs
```

The bundles are built by `npm run bundle:server` with esbuild and inline every
dependency; only Node.js >= 24 is required. `driver.kind` is the path of the
one driver module loaded at startup (`./drivers/kubernetes.cjs` above), so a
deployment downloads and ships just that driver; a missing driver fails fast
with the resolved path. The Docker image ships both driver bundles by default;
build it with `--build-arg RWT_DRIVER=kubernetes` (or `docker`) to include only
one. Optional native accelerators (`bufferutil`, `utf-8-validate`,
`cpu-features`) are probed and skipped automatically when absent.

Source maps are not shipped: Node only reads them with `--enable-source-maps`,
and they roughly triple the archive size. `npm run bundle:server` still writes
them under `server/dist/` for local debugging; to publish a debug archive,
run `RWT_PACKAGE_SOURCEMAP=1 npm run package:server`.

## Configure

Copy the provided defaults and edit them:

```bash
cp default.config.mjs gateway.config.mjs
```

At minimum, set:

```js
driver: {
  // Path to the driver module; relative paths resolve against this file.
  kind: './drivers/kubernetes.cjs',
  // Every other field here is passed to the driver unchanged.
  namespaces: ['team-a'],
},
publicUrl: 'wss://gateway.example.com',
authzUrl: 'https://authz.internal/authorize',
authzToken: process.env.AUTHZ_TOKEN,
```

Notes:

- The config file supports `.mjs`, `.js`, and `.json`; `.js`/`.mjs` may read
  `process.env`, `.json` cannot.
- `driver.kind` is required and is the path of a driver module (relative paths
  resolve against the config file); the gateway does not probe the
  environment. Exactly that one driver is loaded at startup.
- All other `driver` fields are passed to the driver as-is: the gateway does
  not validate, default, or restrict them, and they are not merged with
  defaults. A driver module exports `create(options, log)`, where `options` is
  that object without `kind`.
- `default.config.mjs` ships with `driver.kind: './drivers/docker.cjs'` and no
  external authorization; do not use it unchanged in production.
- Sessions are keyed by target, commit, quality, and subject; clients with the
  same key share one VS Code Server. When authorization is disabled or omits
  the subject, the gateway uses `public`.
- `sessionTtlSeconds` (default `86400`) is the fallback session lifetime when
  authz does not return `ttlSeconds`; set it to `0` to disable the fallback.
  Expiry only removes idle sessions: active gateway connections are never
  force-closed by the TTL.
- The built-in installer starts code-server with
  `--port=<dynamicPort.start>-<dynamicPort.end>` (default `10000-65535`) and
  writes `<serverInstallDir>/.rwt/<key>.json` containing the actual port,
  token, and pid (mode `600`). Keep the range allowed by your
  NetworkPolicy/firewall. A gateway restart adopts the running server from this
  file; TTL cleanup kills the pid and removes the file. `targetPort` is only
  used by the `prepareCommand` test hook.
- The gateway sends a WebSocket ping every `wsHeartbeatIntervalMs` (default
  `30000`) and terminates a tunnel that misses a pong; target TCP sockets also
  enable OS keepalive. This detects a missing app or host/network failure, but
  not a hung server process whose kernel still acknowledges TCP.
- `reconnectionGraceTimeSeconds` is passed to code-server as
  `--reconnection-grace-time`; when unset the server default is used
  (currently 10800s). A target server restart is required for changes to take
  effect.
- Do not commit real tokens. Prefer `process.env` or a mounted secret.
- Custom drivers only need `driver.kind` pointing at their module plus
  whatever fields they read from `options`.
- For offline clusters, point `serverDownloadUrlTemplate` at an internal mirror
  and mount a persistent `serverCacheDir`.

## Run

```bash
node gateway.cjs --config ./gateway.config.mjs
```

The gateway listens on `0.0.0.0:8080` by default.

Health check:

```bash
curl http://127.0.0.1:8080/health
```

The extension's post-disconnect status check is
`GET /tunnel/<id>/status?token=<wsToken>`:

- `200` — the session is valid; active sessions are not port-probed;
- `401` — session missing, expired, or token mismatch;
- `410` — no active tunnel and the target port is unreachable after three probes.

## Kubernetes RBAC

The gateway needs permission in the target namespaces:

```yaml
rules:
  - apiGroups: [""]
    resources: ["pods"]
    verbs: ["get", "list"]
  - apiGroups: [""]
    resources: ["pods/exec"]
    verbs: ["get", "create"]
```
