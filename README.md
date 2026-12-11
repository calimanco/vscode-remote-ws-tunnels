# Remote WS Tunnels

[English](README.en.md) | [简体中文](README.md)

**通过一个 WebSocket 网关，把 VS Code 远程窗口连接到容器 / Pod 内的 VS Code Server。**
客户端只需能访问网关，无需直连目标网络。

## 简介

RWT 是官方 [Remote - Tunnels](https://code.visualstudio.com/docs/remote/tunnels)
的私有化实现：不使用 Microsoft 的隧道服务，而是用自建网关把 VS Code 远程窗口
连接到容器 / Pod 内的 VS Code Server。

与官方 Remote - Tunnels 的差异：

- **自建隧道**：隧道由自己的网关承载，可部署在内网；鉴权（可选 webhook）与
  访问控制由自己掌握，不经过 Microsoft 服务。
- **目标粒度**：目标经 Docker / Kubernetes 驱动解析为容器或 Pod，而不是事先
  运行 `code tunnel` 的某一台机器。
- **接入方式**：客户端通过本仓库的 VS Code 扩展（`resolvers` proposed API）
  接入；不实现 Microsoft 的 tunnel 协议，也不使用官方 `code tunnel` CLI。
- **复用官方 Server**：目标内运行的仍是官方 VS Code Server，按客户端 VS Code
  的 commit / quality 匹配版本，远程开发体验与官方 Remote 一致。

RWT 由两部分组成：

- **VS Code 扩展**（`extension/`）：注册自定义 remote authority 解析器。
  打开 `vscode-remote://<prefix>+<target>/...` 时，扩展读取本机 VS Code 的
  commit / quality，向网关申请会话，然后把 VS Code 的远程连接通过 WebSocket
  管道接到网关。
- **网关**（`server/`）：接收会话请求，校验鉴权、解析目标容器，按需在目标内
  安装并启动 VS Code Server，随后在客户端 WebSocket 与目标端口之间双向转发。
  网关是**免依赖单文件包**（`gateway.cjs`），驱动（Docker / Kubernetes）单独
  打包、按配置路径加载。

会话按 `target + commit + quality + subject` 复用：同一目标的多个 VS Code 窗口
共享一个后端 VS Code Server。

## 架构

```mermaid
flowchart LR
    subgraph Client["开发者本机"]
        VS["VS Code 窗口<br/>Remote WS Tunnels 扩展"]
    end

    subgraph GW["网关进程（gateway.cjs + drivers/）"]
        API["HTTP API<br/>POST /v1/sessions · GET /health"]
        SESS["Session Manager<br/>复用 · TTL · 心跳"]
        AUTHZ["鉴权客户端"]
        INST["VS Code Server 安装器<br/>下载 · 缓存 · 启动"]
        RELAY["WebSocket ↔ TCP 转发"]
        DRV["驱动加载器<br/>按 driver.kind 路径加载"]
    end

    subgraph Target["目标环境"]
        D["Docker 守护进程"]
        K["Kubernetes API"]
        T["目标容器 / Pod<br/>$HOME/.vscode-server<br/>code-server（动态端口）"]
    end

    AZ["外部鉴权服务（可选）"]
    DL["VS Code Server 下载源<br/>或内网镜像"]

    VS -->|"HTTPS：建会话 + Bearer token"| API
    API --> AUTHZ
    AUTHZ -.->|"allow · subject · TTL"| API
    API --> SESS
    SESS --> DRV
    DRV --> D
    DRV --> K
    SESS --> INST
    INST -->|"下载 / 校验 / 写入"| T
    INST --> DL
    VS <-->|"WSS：/tunnel/:id 双向字节流"| RELAY
    RELAY <--> T
```

### 一次连接的过程

```mermaid
sequenceDiagram
    autonumber
    participant VS as VS Code 窗口
    participant GW as 网关
    participant AZ as 鉴权服务（可选）
    participant RT as 驱动 + 目标运行时
    participant T as 目标容器 / Pod

    VS->>GW: POST /v1/sessions {target, commit, quality}
    GW->>AZ: 校验 Bearer token
    AZ-->>GW: allow + subject + TTL
    GW->>RT: resolve(target)
    RT-->>GW: 容器地址 / 端口
    GW->>T: 探测或安装 VS Code Server，启动 code-server
    T-->>GW: 动态端口就绪
    GW-->>VS: 201 {wsUrl, connectionToken}
    VS->>GW: WebSocket GET /tunnel/:id?token=...
    GW->>T: 连接目标端口
    Note over VS,T: VS Code 协议经网关双向转发，按心跳保活
```

## 快速开始

> 以下以 **Docker 驱动 + 本机运行** 为例；Kubernetes 见
> [server/README.md](server/README.md)。

### 0. 前置条件

- Node.js **>= 24**（网关）
- Docker（docker 驱动），或一个有 Pods/exec 权限的 Kubernetes 集群（kubernetes 驱动）
- VS Code **^1.125.0**
- 目标容器需要 `sh`、`tar` 和可写的 `$HOME`（网关会把 VS Code Server 装进去）

### 1. 获取或构建网关

**方式 A：发布包（推荐）**

```bash
tar -xzf rwt-gateway-bundled-<version>.tar.gz
tar -xzf rwt-gateway-driver-docker-<version>.tar.gz -C rwt-gateway-bundled-<version>
cd rwt-gateway-bundled-<version>
```

**方式 B：从源码构建**

```bash
npm ci
npm run bundle:server     # 产物：server/dist/gateway.cjs、server/dist/drivers/*.cjs
```

### 2. 配置

发布包内复制默认配置：

```bash
cp default.config.mjs gateway.config.mjs
```

源码构建时从 `server/default.config.mjs` 复制，并把 `driver.kind` 改成
`./server/dist/drivers/docker.cjs`。

最小可用配置（`gateway.config.mjs`）：

```js
export default {
  driver: {
    // 发布包布局；源码构建时改为 './server/dist/drivers/docker.cjs'
    kind: './drivers/docker.cjs',
    socket: '/var/run/docker.sock',
  },
  host: '0.0.0.0',
  port: 8080,
  // 返回给扩展的 WebSocket 地址；跨主机/TLS 时改成 wss://gateway.example.com
  publicUrl: 'ws://127.0.0.1:8080',
};
```

Kubernetes 驱动只需替换 `driver` 部分（驱动包改成
`rwt-gateway-driver-kubernetes-<version>.tar.gz`）：

```js
driver: {
  kind: './drivers/kubernetes.cjs',
  namespaces: ['team-a'],
},
publicUrl: 'wss://gateway.example.com',
```

要点：

- `driver.kind` 是驱动模块路径，相对路径按**配置文件所在目录**解析；其余
  `driver` 字段原样传给驱动，网关不校验。
- `driver.configs` 已不存在，驱动选项直接平铺在 `driver` 下。
- 首次连接时，网关按扩展提供的 commit 下载 VS Code Server 并缓存到
  `serverCacheDir`；离线环境可用 `serverDownloadUrlTemplate` 指向内网镜像。

### 3. 启动网关

```bash
# 发布包
node gateway.cjs --config ./gateway.config.mjs

# 源码构建
node server/dist/gateway.cjs --config ./gateway.config.mjs
```

确认健康：

```bash
curl http://127.0.0.1:8080/health
# {"ok":true,"driver":"docker"}
```

准备一个目标容器（示例）：

```bash
docker run -d --name demo debian:bookworm-slim sleep infinity
```

### 4. 安装 VS Code 扩展

从 release 下载 `remote-ws-tunnels-<version>.vsix` 直接安装，或在源码中自行打包：

```bash
npm ci
npm run package:extension   # 生成 extension/remote-ws-tunnels-<version>.vsix
code --install-extension extension/remote-ws-tunnels-<version>.vsix
```

该扩展使用 proposed API `resolvers`，需要在启动 VS Code 时允许：

```bash
code --enable-proposed-api Linli.remote-ws-tunnels
```

生产环境可在 VS Code 的 `product.json` 中加入
`"extensionEnabledApiProposals": { "Linli.remote-ws-tunnels": ["resolvers"] }`，
详见 [extension/README.md](extension/README.md)。

### 5. 配置网关地址

在 VS Code `settings.json` 中：

```json
{
  "remoteWsTunnels.tunnels": [
    { "prefix": "docker", "address": "http://127.0.0.1:8080" }
  ]
}
```

| 字段 | 说明 |
|---|---|
| `prefix` | remote authority 前缀，如 `docker` |
| `address` | 网关地址（`http(s)` / `ws(s)` 或主机名） |
| `token` | 可选，作为 Bearer token 交给网关鉴权 |
| `secure` | 地址未写 scheme 时使用 https/wss |

### 6. 打开远程窗口

任选一种：

- 命令面板：`Remote WS Tunnels: Open Remote Folder`，输入 `docker+demo`
- 命令行：`code --remote docker+demo /workspace`
- URI：`vscode-remote://docker+demo/workspace`

其中 `demo` 是目标容器名（也支持容器 ID / 容器 IP；Kubernetes 驱动下是 Pod 名或
Pod IP）。首次连接时网关会自动下载并安装对应 commit 的 VS Code Server。

## 使用 Docker 镜像

[server/Dockerfile](server/Dockerfile) 是多阶段构建：build 阶段执行 `npm ci` +
esbuild 生成 `gateway.cjs` 和驱动包，运行阶段只带 `gateway.cjs`、`drivers/*.cjs`
和默认配置，**不含 node_modules、不需要 npm install**。

### 构建

构建上下文必须是仓库根目录：

```bash
docker build -f server/Dockerfile -t rwt-gateway .
```

只带一个驱动（镜像更小，且镜像内的默认配置会自动指向该驱动）：

```bash
docker build -f server/Dockerfile -t rwt-gateway:kubernetes \
  --build-arg RWT_DRIVER=kubernetes .
```

`RWT_DRIVER` 取值为 `all`（默认）、`docker`、`kubernetes`。

### 运行（Docker 驱动）

镜像内默认配置使用 docker 驱动，因此需要挂载 Docker socket；实际部署建议再挂
自己的配置文件：

```bash
docker run -d --name rwt-gateway -p 8080:8080 \
  -v /var/run/docker.sock:/var/run/docker.sock \
  -v "$PWD/gateway.config.mjs:/app/default.config.mjs:ro" \
  -v rwt-cache:/var/cache/remote-ws-tunnels/servers \
  rwt-gateway
```

对应的 `gateway.config.mjs`：

```js
export default {
  driver: { kind: './drivers/docker.cjs', socket: '/var/run/docker.sock' },
  host: '0.0.0.0',
  port: 8080,
  publicUrl: 'wss://gateway.example.com',
  serverCacheDir: '/var/cache/remote-ws-tunnels/servers',
};
```

配置挂载到 `/app/default.config.mjs` 时，`driver.kind` 的相对路径以 `/app` 为
基准，即指向镜像内的 `/app/drivers/docker.cjs`。

### 运行（Kubernetes 驱动）

用 `RWT_DRIVER=kubernetes` 构建的镜像，默认配置已指向 kubernetes 驱动。

- **集群内**：把镜像部署为 Pod，按 RBAC 给 ServiceAccount 授权即可，不需要挂
  socket；参考 [server/deploy/ingress.yaml](server/deploy/ingress.yaml) 和
  server README 的 RBAC 一节。
- **集群外调试**：挂载 kubeconfig（容器内以 root 运行，默认读取
  `/root/.kube/config`）：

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

需要鉴权时用 `-e AUTHZ_TOKEN=...` 把 `authzToken` 依赖的环境变量传进容器。

### 说明

- **缓存**：`serverCacheDir` 缓存下载的 VS Code Server 包，建议挂持久化卷；
  不挂也能运行，但容器重启后会重新下载。
- **对外地址**：`publicUrl` 必须是客户端可达的地址，通常由 Ingress/TLS 终止为
  `wss://`。
- **端口**：镜像 `EXPOSE` 8080，实际监听端口由配置的 `port` 决定。
- **安全**：挂载 Docker socket 等价于把宿主机 root 权限交给容器，仅在受控环境
  使用；生产/多租户建议用 Kubernetes 驱动。
- **本地联调**：`docker compose up -d --build` 会同时启动 gateway 和测试 target
  （见「常用命令」）。

## 常用命令

```bash
npm run check              # eslint + tsc
npm run compile            # 编译扩展与网关到 out/
npm run bundle:server      # esbuild 构建 gateway.cjs + 驱动分包
npm run package:server     # 生成发布包：核心包 + 每个驱动一个包
npm run package:extension  # 打包 VSIX
npm run test:bundle        # 免依赖 / 驱动拆分测试
```

其余测试：`npm run test:drivers`、`test:defaults`、`test:authz`、
`test:control`、`test:heartbeat`、`test:installer`、`test:upgrade`。

本仓库还带了一套联调环境（gateway + echo target，使用
[server/test/gateway.config.mjs](server/test/gateway.config.mjs)，仅供本地验证）：

```bash
docker compose up -d --build
GATEWAY_URL=http://localhost:18080 TARGET=rwt-target GATEWAY_TOKEN=dev-token \
  node server/test/smoke.mjs
```

## 项目结构

```text
.
├── extension/            # VS Code 扩展（resolvers API）
├── server/               # 网关
│   ├── src/              # 源码（config / sessions / installer / drivers）
│   ├── scripts/          # esbuild 打包 + 发布包脚本
│   ├── test/             # 单元 / 联调测试
│   ├── deploy/           # Service / Ingress 示例
│   └── Dockerfile        # 多阶段构建：只带 gateway.cjs + drivers/
├── release/              # 发布产物（git 忽略）
└── docker-compose.yml    # 本仓库联调环境
```

## 部署

- **容器镜像**：见上面的「使用 Docker 镜像」。
- **Kubernetes**：参考 [server/deploy/ingress.yaml](server/deploy/ingress.yaml)
  与 [server/README.md](server/README.md) 中的 RBAC；网关会话保存在
  内存中，未做共享状态前保持单副本。
- **反向代理**：需要支持 WebSocket upgrade，并放宽读写超时（示例 Ingress 已配置
  `proxy-read-timeout: 3600`）。
- **安全**：生产环境务必配置 `authzUrl`/`authzToken` 并启用 TLS；扩展里的
  `token` 是用户凭据，不应提交到仓库。

## 文档

- 网关：[server/README.md](server/README.md) ·
  [English](server/README.en.md)
- 扩展：[extension/README.md](extension/README.md) ·
  [English](extension/README.en.md)
