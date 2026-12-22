# dsh-fishpond-subagent-antigravity

<p align="center"><img src="icon.svg" alt="Fishpond Antigravity subagent logo" width="96" /></p>

<p align="center"><img src="https://img.shields.io/badge/DSH-0.3.0--rc.4-blue?style=flat" alt="DSH" /> <img src="https://img.shields.io/badge/Node.js-24%2B-3c873a?style=flat" alt="Node.js" /> <img src="https://img.shields.io/badge/platform-Linux%20x86__64-0f766e?style=flat" alt="Platform" /> <img src="https://img.shields.io/badge/isolation-bwrap-6b46c1?style=flat" alt="Isolation" /> <img src="https://img.shields.io/badge/license-MIT-green?style=flat" alt="License" /></p>

<p align="center"><a href="README.md">English</a> | <a href="README.zh-CN.md">简体中文</a></p>

DSH `0.3.0-rc.4` 的本地一次性 Antigravity（Agy）子智能体。注册 provider `fishpond-antigravity` 和工具 `subagent_antigravity`（`maxDepth: provider-managed`）。

## 前置条件

- Linux x86_64、Node.js 24+，以及支持用户命名空间、fd 绑定和 seccomp 的 `/usr/bin/bwrap`。
- 当前用户所有、可执行且非空的 `/usr/local/bin/agy`（支持 ACP，无符号链接或特殊权限位）。
- `/usr/bin/secret-tool` 和已登录的个人 Google OAuth 会话（在宿主机执行 `agy login`），且 DSH 用户可读取。

## 构建与安装

```sh
npm install --no-package-lock --ignore-scripts
npm run check   # typecheck、测试、构建 -> lib/index.js
```

通过 DSH 插件管理器添加构建目录，或执行 `dsh plugin --profile <名称> add <插件目录绝对路径>`。测试使用模拟凭据、进程和 ACP，不启动真实 bwrap、secret-tool 或 Agy。

## 配置

- `isolation`：默认 `workspace-write`；设为 `empty` 时仅审阅 prompt（笼内固定 `/tmp/review`，不挂载工作区或 shell）。
- `timeoutMs`：默认 `900000`（正有限数，最大 2147483647，包含启动和响应时间）。
- `providerName`：默认 `fishpond-antigravity`；修改时同步更新 `cordis.patch.yml` 中工具的 `provider`。

默认插件项见 `cordis.patch.yml`。

## 行为与限制

- 每次调用创建新的 Agy ACP 会话，不支持续跑或人工审批；prompt 需直接包含任务和必要上下文，只返回正常结束的非空文本。
- `workspace-write` 下 `request.cwd` 以读写方式挂载到 bwrap 内，`.git` 只读保护；拒绝工作区外写入、写入 `.git`、符号链接访问、嵌套编排和危险命令，未知工具默认拒绝。
- 不挂载宿主 HOME、密钥环或 DBus；私有临时 HOME（0700）中的 OAuth 副本（0600）在关闭后删除。笼内仅挂载 `/bin/sh`（`PATH=/bin`）；共享网络命名空间，seccomp 限制为 IPv4/IPv6。**prompt 和工作区内容可能发往模型服务，请勿提供凭据或敏感信息。**
- 仅接受 Agy 上报的 `gemini-4-neon-high`、`gemini-4-neon`、`gemini-3.5-flash`、`gemini-3.1-pro`（可带 `google/` 或 `models/` 前缀）。模型或会话不匹配、未知事件、输出超限和异常退出均会失败。

## 许可证

MIT，见 [LICENSE](LICENSE)。
