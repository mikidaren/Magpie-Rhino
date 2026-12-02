# Magpie-Rhino 1.0.2

**Magpie-Rhino is the official Magpie Marketplace bridge to [MikiRhino](https://github.com/mikidaren/MikiRhino), supporting Rhino 8.20+ and Rhino 9.**

The package connects Magpie models and custom route groups to MikiRhino and exposes MikiRhino's native MCP tools to standard MCP clients. MikiRhino owns geometry, document binding, approvals and Undo transactions. Version 1.0.0 replaced the former bundled Rhino plugin, RhinoAI integration, Agent loop, OpenBIM copy and IFC runtime with a small, dependency-free Node.js adapter.

**Magpie-Rhino 是 [MikiRhino](https://github.com/mikidaren/MikiRhino) 的官方 Magpie 插件市场桥接包，支持 Rhino 8.20+ 与 Rhino 9。**

本包将 Magpie 模型和自定义路由组连接到 MikiRhino，并向标准 MCP 客户端提供 MikiRhino 的原生工具。几何操作、文档绑定、审批和撤销事务均由 MikiRhino 负责。1.0.0 已移除原有 Rhino 插件、RhinoAI 适配、内置 Agent 循环、OpenBIM 副本与 IFC 运行时。

Version 1.0.2 uses a pure Magpie Agent manifest. `magpie.agent` is the only plugin entry; `main`, `exports` and `bin` are omitted to avoid manifest classification errors when loading with `magpie plugin add ./Magpie-Rhino`.

1.0.2 使用纯 Magpie Agent 清单，仅通过 `magpie.agent` 注册，不含 `main`、`exports` 或 `bin` 字段，避免执行 `magpie plugin add ./Magpie-Rhino` 加载时出现清单分类错误。

## Install / 安装

1. **Install MikiRhino in Rhino.** Open Rhino `PackageManager`, search for `miki-rhino`, install it and restart Rhino. Alternatively, install the appropriate `.yak` from [MikiRhino Releases](https://github.com/mikidaren/MikiRhino/releases). Open a `.3dm` document and the `MikiRhino` panel.

   **先安装 MikiRhino。** 在 Rhino 的 `PackageManager` 中搜索并安装 `miki-rhino`，然后重启 Rhino；也可从上述 Releases 安装对应的 `.yak`。打开一个 `.3dm` 文档与 `MikiRhino` 面板。

2. **Install Magpie-Rhino from the Magpie plugin marketplace**, or run the following from this repository. On Magpie's Agents page, connect a model or custom route group. The selected ID is kept exactly, including `provider/model/x`, `group/smart-split` and `auto/balanced`.

   **再从 Magpie 插件市场安装 Magpie-Rhino**，或在本仓库运行以下命令。在 Magpie Agents 页面连接模型或自定义路由组；带斜杠的 ID 将完整保留。

```sh
magpie plugin add ./Magpie-Rhino
```

The Marketplace identity remains `@magpie-community/agent-rhino9-ai` / `rhino9-ai`, so existing Marketplace records retain their identity. The name is historical; the native plugin supports both Rhino 8.20+ and Rhino 9. Open the MikiRhino panel to use the configured model connection. The old `RhinoAI` panel and `_MCPStart` command are no longer needed.

市场包名和 Agent ID 继续使用 `@magpie-community/agent-rhino9-ai` / `rhino9-ai`，保持已有安装记录的身份连续性。名称中的“9”是历史标识；原生插件支持 Rhino 8.20+ 与 Rhino 9。模型连接配置完成后打开 MikiRhino 面板使用，无需旧版 `RhinoAI` 或 `_MCPStart`。

## Connect MCP tools / 接入 MCP 工具

MikiRhino provides 70 native MCP tools; `tools/list` from the running version is the authoritative inventory. MCP is opt-in: run `MikiRhinoMcpStart` in Rhino, or enable **Auto-start MCP bridge** in MikiRhino Settings. The bridge binds to the active document.

MikiRhino 提供 70 个原生 MCP 工具，当前安装版本的实际工具清单以 `tools/list` 为准。请在 Rhino 运行 `MikiRhinoMcpStart`，或在 MikiRhino 设置中启用**自动启动 MCP 桥接**。桥接会绑定当前活动文档。

Node.js **20 or newer** is required for the adapter. Test the connection without modifying geometry:

桥接程序需要 **Node.js 20 或更高版本**。以下命令只执行握手、枚举工具并关闭会话，不修改几何：

```sh
node ./Magpie-Rhino/mcp-stdio-proxy.mjs --doctor
node ./Magpie-Rhino/mcp-stdio-proxy.mjs --doctor --zh --json
```

To run the MCP Stdio server, launch the proxy directly with Node from the repository root:

在仓库根目录通过 Node 直接启动代理，即可运行 MCP Stdio 服务端：

```sh
node ./Magpie-Rhino/mcp-stdio-proxy.mjs
```

In **Magpie Library → MCP servers**, use `node "<path>/Magpie-Rhino/mcp-stdio-proxy.mjs"` as the command. Replace `<path>` with the absolute path to this repository and keep the script path quoted if it contains spaces. For MCP clients with separate command and argument fields:

在 **Magpie Library → MCP servers** 中，将命令设为 `node "<path>/Magpie-Rhino/mcp-stdio-proxy.mjs"`。把 `<path>` 替换为仓库的绝对路径；路径含空格时保留引号。命令与参数分开配置的 MCP 客户端可使用：

```json
{
  "mcpServers": {
    "miki-rhino": {
      "command": "node",
      "args": ["C:/path/to/Magpie-Rhino/Magpie-Rhino/mcp-stdio-proxy.mjs"]
    }
  }
}
```

Adjust the absolute path to your checkout. Clients with a different configuration format should use the same command and arguments. Standard output carries newline-delimited JSON-RPC only; diagnostics go to standard error.

请将路径改为实际位置。采用其他配置格式的客户端使用相同的命令和参数即可。默认运行时，标准输出仅传输逐行 JSON-RPC，诊断日志写入标准错误。

## Diagnosis / 故障自检

`--doctor [--en|--zh] [--json]` checks descriptor permissions, process liveness, the full MCP handshake and every tool-list page, then sends authenticated DELETE to close its session. A successful summary includes Rhino version, document name and tool count.

`--doctor [--en|--zh] [--json]` 会检查发现文件权限和进程状态，完成 MCP 握手并读取全部工具列表，随后发送带认证的 DELETE 关闭会话。成功结果包含 Rhino 版本、文档名和工具总数。

| Code / 错误码 | Next step / 修复操作 |
| --- | --- |
| `MIKIRHINO_NOT_INSTALLED` | Install `miki-rhino` through PackageManager or Releases, then restart Rhino. / 安装 MikiRhino 并重启 Rhino。 |
| `RHINO_NOT_RUNNING_OR_NO_DOCUMENT` | Launch Rhino 8.20+ or Rhino 9 and open a `.3dm` document. / 启动受支持的 Rhino 并打开文档。 |
| `BRIDGE_NOT_STARTED` | Run `MikiRhinoMcpStart` or enable auto-start in MikiRhino Settings. / 启动桥接或在设置中开启自动启动。 |
| `BRIDGE_SECURITY_OR_HANDSHAKE_ERROR` | Stop and restart the MikiRhino MCP bridge in Rhino, then run doctor again. / 在 Rhino 中停止并重启 MCP 桥接，再次自检。 |

A missing discovery directory indicates that no MikiRhino configuration was found; it is not an installed-package registry. An existing directory without a live descriptor gives the bridge-start action. A stale PID or a descriptor with no active document gives the launch/open-document action.

未发现配置目录时，自检提示安装；已有目录但没有活动发现文件时，提示启动桥接；PID 已过期或发现信息表明没有活动文档时，提示启动 Rhino 并打开文档。配置目录只用于发现连接，不作为系统安装注册表。

## Security and reconnects / 安全与重连

- **Current-account discovery.** Windows reads `%APPDATA%\MikiRhino\mcp-bridge.json`; Unix reads `~/.config/miki-rhino/mcp-bridge.json`. Every path component is checked for links; Windows also checks reparse points and the protected ACL. Unix requires the current owner and no group/other permissions. Files over 64 KiB, duplicate/unknown fields and invalid endpoints are rejected.
- **Local transport.** MCP requests use direct HTTP to the literal loopback endpoints allowed by the [MikiRhino bridge contract](https://github.com/mikidaren/MikiRhino/blob/main/docs/architecture/MAGPIE-BRIDGE.md), with no ambient proxy, redirects or cookies. Tokens stay in native memory and the Authorization header. Error, JSON, doctor and Stdio output are redacted.
- **Document-aware recovery.** Read operations may rediscover and reconnect once. A failed `tools/call` is never automatically replayed. Check the active document and the actual outcome before explicitly retrying; a lost response does not establish whether a write committed.
- **Native approval.** Requests go through MikiRhino's `SafetyGate` and Undo transactions. The adapter does not grant extra permissions or execute geometry itself. Cancellation is an MCP notification; it does not undo earlier committed changes.

桥接只读取当前账户的发现文件，并验证逐级路径、文件权限、完整 Schema 和环回端点。Windows 验证受保护的 ACL 与 Reparse Point，Unix 验证文件所有者及权限。传输直接连接本机，不使用代理、重定向或 Cookie；令牌仅保留在本机传输内存和认证请求头中。

文档切换或桥接重启后，读取操作最多重连一次。修改型调用失败后不会自动重发；请先确认当前文档和已执行结果，再决定是否重试。所有修改仍由 MikiRhino 原生 `SafetyGate` 审批并使用原生撤销事务。取消请求不会撤销此前已提交的修改。修复权限问题时请在 Rhino 重启桥接，无需复制或粘贴 Bearer Token。

## Development / 开发

The published package has zero third-party runtime dependencies and zero install lifecycle hooks. It contains the Agent descriptor, one bridge module, one CLI, README, package metadata and MIT license.

发布包无第三方运行时依赖，无安装生命周期钩子，仅包含 Agent、桥接模块、命令行代理、README、包元数据和 MIT 许可证。

```sh
node --test tests/*.test.mjs
npm pack ./Magpie-Rhino --dry-run
```

GitHub Actions runs the cleanup, manifest, full Node test and exact pack-inventory checks on **Ubuntu and Windows with Node 22**. Windows runs the real ACL branch. Protocol tests use local mock servers; native Rhino 8/9 startup, document switching during approval and the live Magpie Gateway remain release smoke-test items. Unix discovery support describes the client library; available native Rhino distributions follow MikiRhino Releases.

GitHub Actions 使用 Node 22 在 **Ubuntu 与 Windows** 运行目录清理、市场清单、全量 Node 测试和精确打包清单检查；Windows 执行真实 ACL 分支。自动化协议测试使用本机模拟服务。发布前还需在 Rhino 8/9 真机检查启动、审批期间切换文档，以及实际 Magpie Gateway 连接。Unix 发现路径是客户端契约，原生插件的可用平台以 MikiRhino Releases 为准。

See the [package README](Magpie-Rhino/README.md) for library usage and advanced options. Licensed under [MIT](LICENSE).

库调用与高级选项见[包内 README](Magpie-Rhino/README.md)。许可证：[MIT](LICENSE)。
