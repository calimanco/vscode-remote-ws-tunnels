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
