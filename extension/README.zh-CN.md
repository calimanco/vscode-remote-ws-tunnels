# Remote WS Tunnels

Languages: English (README.md) | 简体中文 (README.zh-CN.md)

通过配置好的 WebSocket 网关，把 VS Code 远程窗口连接到目标容器。

## 环境要求

- VS Code ^1.125.0；
- 已部署且可访问的 RWT 网关；
- 在 `product.json` 中放行 proposed `resolvers` API 的 VS Code 应用（见下文）。

## 启用 proposed `resolvers` API

本扩展在 `enabledApiProposals` 中声明了 `resolvers`，VS Code 只有在应用的
`product.json` 放行时才会启用它。

在应用的 `product.json`（`appRoot/product.json`）中加入：

```json
"extensionEnabledApiProposals": {
  "Linli.remote-ws-tunnels": ["resolvers"]
}
```

如果已有 `extensionEnabledApiProposals`，将该项合并进去，不要覆盖其他配置。
修改后需要重启应用。

这是应用配置，不需要重新编译 VS Code。如果应用包已签名，修改
`product.json` 后可能需要重新打包或重新签名。

本地测试可以使用：

```bash
code --enable-proposed-api Linli.remote-ws-tunnels
```

请把 `code` 换成你的 VS Code 应用可执行文件。

## 配置

在 `remoteWsTunnels.tunnels` 中为每个 prefix 添加一项：

```json
{
  "remoteWsTunnels.tunnels": [
    {
      "prefix": "example",
      "address": "gateway.example.com:443",
      "target": "10.244.0.10",
      "token": "<用户 token>",
      "secure": true
    }
  ]
}
```

| 字段 | 说明 |
|---|---|
| `prefix` | 远程 authority 前缀，例如 `example`。 |
| `address` | 网关基础 URL 或主机名；不带协议时由 `secure` 决定 http/https。 |
| `target` | 目标容器地址，例如 Pod IP 或短名称。 |
| `token` | 可选的网关鉴权用户 token。 |
| `secure` | `address` 未指定协议时使用 https/wss。 |

修改该配置后需要重载窗口。

## 使用

远程 authority 使用 `<prefix>+<arg>` 形式：

```text
vscode-remote://example+host/path
```

`+` 后面的内容由 VS Code 透传；实际目标取该 prefix 配置的 `target`。例如：

```bash
code --remote example+host /workspace
```

## 安全

- token 是用户凭证，保存在设置中；不要共享；
- 非本地开发环境应使用 TLS（`secure: true` 或 `https/wss` 地址）；
- 扩展不上报遥测数据。

## 安装

在扩展视图中选择 “Install from VSIX” 安装提供的 VSIX，或执行：

```bash
code --install-extension remote-ws-tunnels-<version>.vsix
```
