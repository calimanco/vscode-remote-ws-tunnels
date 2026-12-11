# RWT Gateway

[English](README.en.md) | [简体中文](README.md)

Remote WS Tunnels 网关，用于把 VS Code 远程会话连接到目标容器。

## 包内容

发布由「核心包 + 每个驱动一个包」组成，都不需要 `npm ci`，也不包含
`node_modules/` 或 `package.json`：

```text
rwt-gateway-bundled-<version>.tar.gz           # 网关核心
  gateway.cjs
  default.config.mjs
  deploy/
  README.md
  README.en.md

rwt-gateway-driver-docker-<version>.tar.gz     # Docker 驱动
  drivers/docker.cjs

rwt-gateway-driver-kubernetes-<version>.tar.gz # Kubernetes 驱动
  drivers/kubernetes.cjs
```

## 环境要求

- Node.js >= 24
- `driver.kind` 指向 kubernetes 驱动时需要 Kubernetes 凭证

## 安装

先解压核心包，再把需要的那个驱动包覆盖解压进去（驱动包内只有
`drivers/<name>.cjs`，不会再套一层版本目录）：

```bash
tar -xzf rwt-gateway-bundled-<version>.tar.gz
tar -xzf rwt-gateway-driver-kubernetes-<version>.tar.gz -C rwt-gateway-bundled-<version>
cd rwt-gateway-bundled-<version>
node gateway.cjs --config ./gateway.config.mjs
```

这些文件由 `npm run bundle:server` 使用 esbuild 构建，所有依赖均已内联，只需
Node.js >= 24。`driver.kind` 是启动时加载的驱动模块路径（上例中为
`./drivers/kubernetes.cjs`），因此部署时只需下载并携带用到的那个驱动；驱动缺失
时会直接报错并给出解析后的绝对路径。Docker 镜像默认包含两个驱动包；构建时加
`--build-arg RWT_DRIVER=kubernetes`（或 `docker`）即可只包含一个。可选的原生
加速模块（`bufferutil`、`utf-8-validate`、`cpu-features`）缺失时会自动回退到
纯 JavaScript 实现。

发布包默认不包含 source map：只有加 `--enable-source-maps` 时 Node 才会读取，
而带上它会让压缩包大约变成 3 倍。`npm run bundle:server` 仍会在
`server/dist/` 生成 map 供本地调试；需要发布带 map 的调试包时执行
`RWT_PACKAGE_SOURCEMAP=1 npm run package:server`。

## 配置

复制默认配置并修改：

```bash
cp default.config.mjs gateway.config.mjs
```

至少需要设置：

```js
driver: {
  // 驱动模块路径，相对路径以本配置文件所在目录为基准。
  kind: './drivers/kubernetes.cjs',
  // 其余字段原样传给驱动。
  namespaces: ['team-a'],
},
publicUrl: 'wss://gateway.example.com',
authzUrl: 'https://authz.internal/authorize',
authzToken: process.env.AUTHZ_TOKEN,
```

说明：

- 配置文件支持 `.mjs`、`.js`、`.json`；`.js`/`.mjs` 可以读取
  `process.env`，`.json` 不能。
- `driver.kind` 必填，值为驱动模块路径（相对路径以配置文件所在目录为基准）；
  网关不探测环境，启动时只加载这一个驱动。
- `driver` 中除 `kind` 外的字段会原样传给驱动：网关不校验、不设默认值、
  不做限制，也不与默认配置合并。驱动模块导出 `create(options, log)`，
  `options` 就是去掉 `kind` 后的这个对象。
- `default.config.mjs` 使用 `driver.kind: './drivers/docker.cjs'` 且未开启
  外部鉴权，不要直接用于生产环境。
- 会话按 target、commit、quality、subject 复用；相同 key 的客户端共享同一个
  VS Code Server。未开启外部鉴权或鉴权结果没有 subject 时使用 `public`。
- `sessionTtlSeconds`（默认 `86400`）是 authz 未返回 `ttlSeconds` 时的兜底
  会话有效期；设为 `0` 可关闭兜底。过期只会清理空闲会话，不会强制关闭仍有
  活动连接的会话。
- 内置安装器使用 `--port=<dynamicPort.start>-<dynamicPort.end>`（默认
  `10000-65535`）启动 code-server，并在
  `<serverInstallDir>/.rwt/<key>.json` 写入实际 port、token、pid（权限
  `600`）。请确保 NetworkPolicy/防火墙放行该范围。Gateway 重启后会从该文件
  复用正在运行的 server；TTL 清理会 kill 对应 pid 并删除该文件。`targetPort`
  只用于 `prepareCommand` 测试钩子。
- Gateway 按 `wsHeartbeatIntervalMs`（默认 `30000`）向 tunnel 发送 WebSocket
  ping，未收到 pong 时会终止该 tunnel；目标 TCP 连接也启用了 OS keepalive。
  这能发现 App 消失或目标主机/网络故障，但不能发现内核仍在 ACK、应用进程
  已卡死的 server。
- `reconnectionGraceTimeSeconds` 会作为 `--reconnection-grace-time` 传给
  code-server；未设置时使用 server 默认值（当前为 10800s）。修改后需要重启
  目标 server 才生效。
- 不要提交真实 token；建议使用 `process.env` 或挂载 Secret。
- 自定义驱动只需把 `driver.kind` 指向模块文件，并自行从 `options` 读取所需字段。
- 离线集群应将 `serverDownloadUrlTemplate` 指向内部镜像源，并为
  `serverCacheDir` 挂载持久化存储。

## 启动

```bash
node gateway.cjs --config ./gateway.config.mjs
```

默认监听 `0.0.0.0:8080`。

健康检查：

```bash
curl http://127.0.0.1:8080/health
```

扩展在连接断开后调用 `GET /tunnel/<id>/status?token=<wsToken>`：

- `200` —— session 有效；有活动连接时不做端口探测；
- `401` —— session 不存在、已过期或 token 不匹配；
- `410` —— 没有活动连接，且连续三次探测目标端口都失败。

## Kubernetes RBAC

网关需要在目标 namespace 中具备以下权限：

```yaml
rules:
  - apiGroups: [""]
    resources: ["pods"]
    verbs: ["get", "list"]
  - apiGroups: [""]
    resources: ["pods/exec"]
    verbs: ["get", "create"]
```
