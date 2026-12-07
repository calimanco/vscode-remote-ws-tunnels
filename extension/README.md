# Remote WS Tunnels

Languages: English (README.md) | 简体中文 (README.zh-CN.md)

Connect VS Code remote windows to target containers through a configured
WebSocket gateway.

## Requirements

- VS Code ^1.125.0.
- A deployed and reachable RWT gateway.
- A VS Code application whose `product.json` allows the proposed `resolvers`
  API for this extension (see below).

## Enabling the proposed `resolvers` API

This extension declares `enabledApiProposals: ["resolvers"]`. VS Code only
enables it when the application's `product.json` allows it.

Add the extension ID to `extensionEnabledApiProposals` in the app's
`product.json` (`appRoot/product.json`), then restart the app:

```json
"extensionEnabledApiProposals": {
  "Linli.remote-ws-tunnels": ["resolvers"]
}
```

If the key already exists, merge this entry into it.

This is application configuration; no VS Code rebuild is required. If the app
bundle is code-signed, editing `product.json` may require repackaging or
re-signing the app.

For local testing, launch the app with:

```bash
code --enable-proposed-api Linli.remote-ws-tunnels
```

Use the executable of your VS Code application in place of `code`.

## Configuration

Add one entry per prefix under `remoteWsTunnels.tunnels`:

```json
{
  "remoteWsTunnels.tunnels": [
    {
      "prefix": "example",
      "address": "gateway.example.com:443",
      "target": "10.244.0.10",
      "token": "<user token>",
      "secure": true
    }
  ]
}
```

| Field | Description |
|---|---|
| `prefix` | Remote authority prefix, for example `example`. |
| `address` | Gateway base URL or host; bare hosts use http/https based on `secure`. |
| `target` | Target container address, such as a Pod IP or short name. |
| `token` | Optional user token for gateway authorization. |
| `secure` | Use https/wss when `address` has no scheme. |

Changes to this setting require reloading the window.

## Usage

Open a remote authority in the form `<prefix>+<arg>`:

```text
vscode-remote://example+host/path
```

The value after `+` is passed through by VS Code; the actual target is the
`target` configured for that prefix. For example:

```bash
code --remote example+host /workspace
```

## Security

- The token is a user credential stored in your settings; do not share it.
- Use TLS (`secure: true` or an `https/wss` address) outside local development.
- The extension does not send telemetry.

## Install

Install the provided VSIX from the Extensions view (“Install from VSIX”), or:

```bash
code --install-extension remote-ws-tunnels-<version>.vsix
```
