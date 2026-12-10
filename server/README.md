# RWT Gateway

[English](README.md) | [简体中文](README.zh-CN.md)

Remote WS Tunnels gateway for connecting VS Code remote sessions to target
containers.

## Package contents

```text
package.json
package-lock.json
out/                  # compiled gateway
default.config.mjs    # documented defaults
deploy/               # example Service/Ingress
README.md
README.zh-CN.md
```

`node_modules/` is intentionally not bundled.

## Requirements

- Node.js >= 24
- Access to your npm registry (or an offline npm cache) for dependencies
- Kubernetes credentials when using `driver.kind: kubernetes`

## Install

From the extracted package root:

```bash
npm ci --omit=dev
```

## Configure

Copy the provided defaults and edit them:

```bash
cp default.config.mjs gateway.config.mjs
```

At minimum, set:

```js
driver: {
  kind: 'kubernetes',
  configs: {
    kubernetes: {
      namespaces: ['team-a'],
    },
  },
},
publicUrl: 'wss://gateway.example.com',
authzUrl: 'https://authz.internal/authorize',
authzToken: process.env.AUTHZ_TOKEN,
```

Notes:

- The config file supports `.mjs`, `.js`, and `.json`; `.js`/`.mjs` may read
  `process.env`, `.json` cannot.
- `default.config.mjs` uses `driver.kind: 'auto'` and no external authorization;
  do not use it unchanged in production.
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
- `driver.configs` is keyed by driver kind. Custom drivers require
  `driver.kind`, `driver.path`, and their own `driver.configs[kind]` section.
- For offline clusters, point `serverDownloadUrlTemplate` at an internal mirror
  and mount a persistent `serverCacheDir`.

## Run

```bash
node out/index.js --config ./gateway.config.mjs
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
