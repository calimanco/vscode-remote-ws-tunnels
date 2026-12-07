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
