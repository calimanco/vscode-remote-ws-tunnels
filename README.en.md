# Remote WS Tunnels

[English](README.en.md) | [简体中文](README.md)

**Connect VS Code remote windows to the VS Code Server inside containers / Pods
through a WebSocket gateway.** The client only needs access to the gateway; no
direct route to the target network is required.

## Overview

RWT is a private implementation of the official
[Remote - Tunnels](https://code.visualstudio.com/docs/remote/tunnels): instead
of using Microsoft's tunnel service, it uses a self-hosted gateway to connect
VS Code remote windows to the VS Code Server inside containers / Pods.

Differences from the official Remote - Tunnels:

- **Self-hosted tunnel**: the tunnel is carried by your own gateway and can be
  deployed inside your network; authorization (an optional webhook) and access
  control stay in your hands and never go through Microsoft services.
- **Target granularity**: targets are resolved to containers or Pods by the
  Docker / Kubernetes driver, rather than a machine that has already run
  `code tunnel`.
- **Client integration**: the client connects through this repository's VS Code
  extension (the `resolvers` proposed API); it does not implement Microsoft's
  tunnel protocol and does not use the official `code tunnel` CLI.
- **Reuses the official server**: the target still runs the official VS Code
  Server, matched to the client VS Code commit / quality, so the remote
  experience matches official Remote.

RWT has two parts:

- **VS Code extension** (`extension/`): registers custom remote authority
  resolvers. When you open `vscode-remote://<prefix>+<target>/...`, the
  extension reads the local VS Code commit / quality, requests a session from
  the gateway, and pipes the VS Code remote connection to the gateway over a
  WebSocket.
- **Gateway** (`server/`): accepts session requests, checks authorization,
  resolves the target container, installs and starts the VS Code Server there
  on demand, and relays traffic in both directions between the client WebSocket
  and the target port. The gateway ships as a **dependency-free single file**
  (`gateway.cjs`); drivers (Docker / Kubernetes) are packaged separately and
  loaded from the configured path.

Sessions are reused by `target + commit + quality + subject`: multiple VS Code
windows for the same target share one backend VS Code Server.

## Architecture

```mermaid
flowchart LR
    subgraph Client["Developer machine"]
        VS["VS Code window<br/>Remote WS Tunnels extension"]
    end

    subgraph GW["Gateway process (gateway.cjs + drivers/)"]
        API["HTTP API<br/>POST /v1/sessions · GET /health"]
        SESS["Session Manager<br/>reuse · TTL · heartbeat"]
        AUTHZ["Authorization client"]
        INST["VS Code Server installer<br/>download · cache · start"]
        RELAY["WebSocket ↔ TCP relay"]
        DRV["Driver loader<br/>loads by driver.kind path"]
    end

    subgraph Target["Target environment"]
        D["Docker daemon"]
        K["Kubernetes API"]
        T["Target container / Pod<br/>$HOME/.vscode-server<br/>code-server (dynamic port)"]
    end

    AZ["External authorization (optional)"]
    DL["VS Code Server download source<br/>or internal mirror"]

    VS -->|"HTTPS: create session + Bearer token"| API
    API --> AUTHZ
    AUTHZ -.->|"allow · subject · TTL"| API
    API --> SESS
    SESS --> DRV
    DRV --> D
    DRV --> K
    SESS --> INST
    INST -->|"download / verify / write"| T
    INST --> DL
    VS <-->|"WSS: /tunnel/:id byte stream"| RELAY
    RELAY <--> T
```

### Connection flow

```mermaid
sequenceDiagram
    autonumber
    participant VS as VS Code window
    participant GW as Gateway
    participant AZ as Authorization (optional)
    participant RT as Driver + target runtime
    participant T as Target container / Pod

    VS->>GW: POST /v1/sessions {target, commit, quality}
    GW->>AZ: verify Bearer token
    AZ-->>GW: allow + subject + TTL
    GW->>RT: resolve(target)
    RT-->>GW: container address / port
    GW->>T: probe or install VS Code Server, start code-server
    T-->>GW: dynamic port ready
    GW-->>VS: 201 {wsUrl, connectionToken}
    VS->>GW: WebSocket GET /tunnel/:id?token=...
    GW->>T: connect to target port
    Note over VS,T: VS Code protocol relayed both ways, kept alive by heartbeats
```

## Quick start

> The example uses the **Docker driver running locally**; for Kubernetes see
> [server/README.en.md](server/README.en.md).

### 0. Prerequisites

- Node.js **>= 24** (gateway)
- Docker (docker driver), or a Kubernetes cluster with Pods/exec permissions
  (kubernetes driver)
- VS Code **^1.125.0**
- The target container needs `sh`, `tar`, and a writable `$HOME` (the gateway
  installs the VS Code Server there)

### 1. Get or build the gateway

**Option A: release archives (recommended)**

```bash
tar -xzf rwt-gateway-bundled-<version>.tar.gz
tar -xzf rwt-gateway-driver-docker-<version>.tar.gz -C rwt-gateway-bundled-<version>
cd rwt-gateway-bundled-<version>
```

**Option B: build from source**

```bash
npm ci
npm run bundle:server     # outputs: server/dist/gateway.cjs, server/dist/drivers/*.cjs
```

### 2. Configure

Copy the default config from the release archive:

```bash
cp default.config.mjs gateway.config.mjs
```

For a source build, copy `server/default.config.mjs` and change `driver.kind`
to `./server/dist/drivers/docker.cjs`.

Minimal config (`gateway.config.mjs`):

```js
export default {
  driver: {
    // release layout; use './server/dist/drivers/docker.cjs' for a source build
    kind: './drivers/docker.cjs',
    socket: '/var/run/docker.sock',
  },
  host: '0.0.0.0',
  port: 8080,
  // WebSocket URL returned to the extension; use wss://gateway.example.com
  // across hosts or with TLS
  publicUrl: 'ws://127.0.0.1:8080',
};
```

For the Kubernetes driver, replace only the `driver` part (and use the
`rwt-gateway-driver-kubernetes-<version>.tar.gz` archive):

```js
driver: {
  kind: './drivers/kubernetes.cjs',
  namespaces: ['team-a'],
},
publicUrl: 'wss://gateway.example.com',
```

Notes:

- `driver.kind` is the driver module path; relative paths resolve against the
  **config file's directory**. Every other `driver` field is passed to the
  driver unchanged; the gateway does not validate it.
- `driver.configs` no longer exists; driver options are flat under `driver`.
- On the first connection the gateway downloads the VS Code Server for the
  commit provided by the extension and caches it in `serverCacheDir`; for
  offline environments point `serverDownloadUrlTemplate` at an internal mirror.

### 3. Start the gateway

```bash
# release archive
node gateway.cjs --config ./gateway.config.mjs

# source build
node server/dist/gateway.cjs --config ./gateway.config.mjs
```

Check health:

```bash
curl http://127.0.0.1:8080/health
# {"ok":true,"driver":"docker"}
```

Prepare a target container (example):

```bash
docker run -d --name demo debian:bookworm-slim sleep infinity
```

### 4. Install the VS Code extension

Download `remote-ws-tunnels-<version>.vsix` from a release, or package it from
source:

```bash
npm ci
npm run package:extension   # writes extension/remote-ws-tunnels-<version>.vsix
code --install-extension extension/remote-ws-tunnels-<version>.vsix
```

The extension uses the proposed `resolvers` API, which must be enabled when
starting VS Code:

```bash
code --enable-proposed-api Linli.remote-ws-tunnels
```

For production, add
`"extensionEnabledApiProposals": { "Linli.remote-ws-tunnels": ["resolvers"] }`
to VS Code's `product.json`; see [extension/README.en.md](extension/README.en.md).

### 5. Configure the gateway address

In VS Code `settings.json`:

```json
{
  "remoteWsTunnels.tunnels": [
    { "prefix": "docker", "address": "http://127.0.0.1:8080" }
  ]
}
```

| Field | Description |
|---|---|
| `prefix` | Remote authority prefix, for example `docker` |
| `address` | Gateway address (`http(s)` / `ws(s)` or a host name) |
| `token` | Optional; sent to the gateway as a Bearer token |
| `secure` | Use https/wss when the address has no scheme |

### 6. Open a remote window

Any of:

- Command Palette: `Remote WS Tunnels: Open Remote Folder`, then enter
  `docker+demo`
- CLI: `code --remote docker+demo /workspace`
- URI: `vscode-remote://docker+demo/workspace`

Here `demo` is the target container name (container ID / IP also work; with the
Kubernetes driver it is a Pod name or Pod IP). On the first connection the
gateway downloads and installs the matching VS Code Server automatically.

## Using the Docker image

[server/Dockerfile](server/Dockerfile) is a multi-stage build: the build stage
runs `npm ci` + esbuild to produce `gateway.cjs` and the driver bundles, while
the runtime stage only ships `gateway.cjs`, `drivers/*.cjs` and the default
config — **no node_modules, no npm install**.

### Build

The build context must be the repository root:

```bash
docker build -f server/Dockerfile -t rwt-gateway .
```

To ship a single driver (smaller image; the baked default config then points at
that driver automatically):

```bash
docker build -f server/Dockerfile -t rwt-gateway:kubernetes \
  --build-arg RWT_DRIVER=kubernetes .
```

`RWT_DRIVER` accepts `all` (default), `docker`, `kubernetes`.

### Run (Docker driver)

The baked default config uses the docker driver, so mount the Docker socket;
mount your own config for real deployments:

```bash
docker run -d --name rwt-gateway -p 8080:8080 \
  -v /var/run/docker.sock:/var/run/docker.sock \
  -v "$PWD/gateway.config.mjs:/app/default.config.mjs:ro" \
  -v rwt-cache:/var/cache/remote-ws-tunnels/servers \
  rwt-gateway
```

Matching `gateway.config.mjs`:

```js
export default {
  driver: { kind: './drivers/docker.cjs', socket: '/var/run/docker.sock' },
  host: '0.0.0.0',
  port: 8080,
  publicUrl: 'wss://gateway.example.com',
  serverCacheDir: '/var/cache/remote-ws-tunnels/servers',
};
```

When the config is mounted at `/app/default.config.mjs`, relative `kind` paths
resolve against `/app`, i.e. the image's `/app/drivers/docker.cjs`.

### Run (Kubernetes driver)

An image built with `RWT_DRIVER=kubernetes` already points its default config at
the kubernetes driver.

- **Inside a cluster**: deploy the image as a Pod and grant the ServiceAccount
  the required RBAC; no socket mount is needed. See
  [server/deploy/ingress.yaml](server/deploy/ingress.yaml) and the RBAC section
  of the server README.
- **Outside a cluster (debugging)**: mount a kubeconfig (the container runs as
  root and reads `/root/.kube/config` by default):

```bash
docker run -d --name rwt-gateway -p 8080:8080 \
  -v "$HOME/.kube:/root/.kube:ro" \
  -v "$PWD/gateway.config.mjs:/app/default.config.mjs:ro" \
  rwt-gateway:kubernetes
```

```js
export default {
  driver: { kind: './drivers/kubernetes.cjs', namespaces: ['team-a'] },
  host: '0.0.0.0',
  port: 8080,
  publicUrl: 'wss://gateway.example.com',
  authzUrl: 'https://authz.internal/authorize',
  authzToken: process.env.AUTHZ_TOKEN,
  serverCacheDir: '/var/cache/remote-ws-tunnels/servers',
};
```

Pass `-e AUTHZ_TOKEN=...` to the container when you use `authzToken`.

### Notes

- **Cache**: `serverCacheDir` caches downloaded VS Code Server tarballs; mount a
  persistent volume. Without it the gateway still runs, but a restart downloads
  again.
- **Public URL**: `publicUrl` must be reachable by clients, usually `wss://`
  terminated by an Ingress/TLS proxy.
- **Port**: the image `EXPOSE`s 8080; the effective port comes from the config.
- **Security**: mounting the Docker socket grants the container host-root
  equivalent access; use it only in trusted environments. Prefer the Kubernetes
  driver for production / multi-tenant setups.
- **Local integration**: `docker compose up -d --build` starts the gateway and
  the test target together (see Commands).

## Commands

```bash
npm run check              # eslint + tsc
npm run compile            # compile extension and gateway to out/
npm run bundle:server      # esbuild: gateway.cjs + driver bundles
npm run package:server     # release archives: core + one per driver
npm run package:extension  # package the VSIX
npm run test:bundle        # dependency-free / driver split tests
```

Other tests: `npm run test:drivers`, `test:defaults`, `test:authz`,
`test:control`, `test:heartbeat`, `test:installer`, `test:upgrade`.

The repository also ships a local integration setup (gateway + echo target,
using [server/test/gateway.config.mjs](server/test/gateway.config.mjs); local
verification only):

```bash
docker compose up -d --build
GATEWAY_URL=http://localhost:18080 TARGET=rwt-target GATEWAY_TOKEN=dev-token \
  node server/test/smoke.mjs
```

## Project layout

```text
.
├── extension/            # VS Code extension (resolvers API)
├── server/               # gateway
│   ├── src/              # source (config / sessions / installer / drivers)
│   ├── scripts/          # esbuild bundling + release packaging
│   ├── test/             # unit / integration tests
│   ├── deploy/           # Service / Ingress examples
│   └── Dockerfile        # multi-stage: ships only gateway.cjs + drivers/
├── release/              # release artifacts (git-ignored)
└── docker-compose.yml    # local integration setup
```

## Deployment

- **Container image**: see "Using the Docker image" above.
- **Kubernetes**: see [server/deploy/ingress.yaml](server/deploy/ingress.yaml)
  and the RBAC section in [server/README.en.md](server/README.en.md). Sessions live
  in memory, so keep a single replica until shared state is added.
- **Reverse proxy**: must support WebSocket upgrades and relaxed read/write
  timeouts (the example Ingress sets `proxy-read-timeout: 3600`).
- **Security**: configure `authzUrl`/`authzToken` and enable TLS in production;
  the extension's `token` is a user credential and must not be committed.

## Documentation

- Gateway: [server/README.en.md](server/README.en.md) ·
  [简体中文](server/README.md)
- Extension: [extension/README.en.md](extension/README.en.md) ·
  [简体中文](extension/README.md)
