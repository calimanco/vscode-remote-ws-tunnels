# RWT Gateway

[English](README.md) | [简体中文](README.zh-CN.md)

Remote WS Tunnels 网关，用于把 VS Code 远程会话连接到目标容器。

## 包内容

```text
package.json
package-lock.json
out/                  # 编译后的网关
default.config.mjs    # 带注释的默认配置
deploy/               # Service/Ingress 示例
README.md             # 英文说明
README.zh-CN.md       # 中文说明
```

发布包**不包含** `node_modules/`。

## 环境要求

- Node.js >= 24
- 能访问 npm registry（或使用离线 npm 缓存）以安装依赖
- 使用 `driver.kind: kubernetes` 时需要 Kubernetes 凭证

## 安装

在解压后的包根目录执行：

```bash
npm ci --omit=dev
```

## 配置

复制默认配置并修改：

```bash
cp default.config.mjs gateway.config.mjs
```

至少需要设置：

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

说明：

- 配置文件支持 `.mjs`、`.js`、`.json`；`.js`/`.mjs` 可以读取
  `process.env`，`.json` 不能。
- `default.config.mjs` 使用 `driver.kind: 'auto'` 且未开启外部鉴权，
  不要直接用于生产环境。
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
- `driver.configs` 以驱动 kind 为 key。自定义驱动需要设置
  `driver.kind`、`driver.path`，并在 `driver.configs[kind]` 中提供配置。
- 离线集群应将 `serverDownloadUrlTemplate` 指向内部镜像源，并为
  `serverCacheDir` 挂载持久化存储。

## 启动

```bash
node out/index.js --config ./gateway.config.mjs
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
