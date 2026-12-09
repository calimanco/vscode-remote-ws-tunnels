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
| `token` | 可选的网关鉴权用户 token。 |
| `secure` | `address` 未指定协议时使用 https/wss。 |

目标地址取自远程 authority：`+` 后面的内容会作为 target 传给网关。

修改该配置后需要重载窗口。

## 使用

远程 authority 使用 `<prefix>+<target>` 形式：

```text
vscode-remote://example+10.244.0.10/path
```

例如：

```bash
code --remote example+10.244.0.10 /workspace
```

直接使用 CLI/URI 打开时，需要扩展已经激活；要保证冷启动可靠，请使用下面的
命令方式。如有固定 prefix，也可以自行添加静态 `onResolveRemoteAuthority` 事件。

`+` 是必需的：VS Code 通过 `<prefix>+<target>` 将 authority 路由到已注册的
resolver；第一个 `+` 之后的内容就是 target。

### 命令面板

运行 `Remote WS Tunnels: Open Remote Folder`，输入以下任一形式：

```text
example+10.244.0.10
vscode-remote://example+10.244.0.10
vscode-remote://example+10.244.0.10/workspace
```

prefix 必须是已配置的 tunnel。未提供路径时默认打开 `/`。其他扩展也可以通过
命令调用：

```ts
await vscode.commands.executeCommand('remoteWsTunnels.open', 'example+10.244.0.10');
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

macOS 上如果 `code` 不在 `PATH` 中，可以在命令面板运行
`Shell Command: Install 'code' command in PATH`，或直接使用应用自带的 CLI：

```bash
"/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code" \
  --install-extension remote-ws-tunnels-<version>.vsix
```
