# dsh-fishpond-subagent-antigravity

<p align="center"><img src="icon.svg" alt="Fishpond Antigravity subagent logo" width="96" /></p>

<p align="center"><img src="https://img.shields.io/badge/DSH-0.4.0--rc.1-blue?style=flat" alt="DSH" /> <img src="https://img.shields.io/badge/Node.js-24%2B-3c873a?style=flat" alt="Node.js" /> <img src="https://img.shields.io/badge/platform-Linux%20%7C%20macOS-0f766e?style=flat" alt="Platform" /> <img src="https://img.shields.io/badge/isolation-bwrap%20%7C%20Seatbelt-6b46c1?style=flat" alt="Isolation" /> <img src="https://img.shields.io/badge/license-MIT-green?style=flat" alt="License" /></p>

<p align="center"><a href="README.md">English</a> | <a href="README.zh-CN.md">简体中文</a></p>

DSH `0.4.0-rc.2` 的本地一次性 Antigravity（Agy）子智能体。注册 provider `fishpond-antigravity` 和工具 `subagent_antigravity`（`maxDepth: provider-managed`）。

## 前置条件

- Node.js 24+ 和支持 ACP 的 `~/.local/bin/agy`。二进制须由当前用户所有、非空、可执行，不能有符号链接、额外硬链接、特殊权限位或组及其他用户写权限。
- **Linux x86_64** 需要支持用户命名空间、fd 绑定和 seccomp 的 `/usr/bin/bwrap`。宿主通过 `/usr/bin/secret-tool` 读取 `agy login` 的个人 Google OAuth 会话（服务 `gemini`，账户 `antigravity`）。
- **macOS arm64/x64** 需要 `/usr/bin/sandbox-exec` 且默认拒绝的 profile 能正常加载。**当前插件拒绝在 macOS 上运行任务**，待私有 HOME 下的真实 OAuth 和 TLS 经完整 ACP 对话验证后再开放。显式选择 Seatbelt 也会执行此检查。

## 构建与安装

```sh
npm install --no-package-lock --ignore-scripts
npm run check   # typecheck、测试、构建 -> lib/index.js
```

通过 DSH 插件管理器添加构建目录，或执行 `dsh plugin --profile <名称> add <插件目录绝对路径>`。测试使用合成凭据和模拟 ACP，不读取真实凭据，无需登录。macOS 集成测试会运行真实 `sandbox-exec` 和本机回环监听器，需在允许加载 profile 的环境中执行。Linux 专属的 bwrap 测试使用模拟进程。

### macOS OAuth 手动验证

在受信任的宿主上运行 `node tests/seatbelt-live.ts`，仅检查 Seatbelt、Agy 1.6.7 和本机回环，不访问 Keychain。即使验证成功，**macOS provider 仍保持关闭**。

仅在用户重新明确授权后执行一次 `node tests/seatbelt-live.ts --live`。预检通过后，宿主尝试读取一次指定的 Keychain 条目，若有 go-keyring 封装则解码，再写入私有 HOME。只要 `keychainAttempts` 为 1，该次授权即已用尽，不得重试。

1. 先在 Seatbelt 空笼中运行 `agy login --status`，子进程无权访问 Keychain。合成验证表明，Agy 1.6.7 需要 `antigravity-oauth-token` 使用其自定义 JSON 格式。纯文本对应 `parse-error`，`{}` 对应 `not-signed-in`，标准 OAuth2 JSON 对应 `unrecognized-format`。凭据过期或被撤销对应 `expired-or-revoked`，其他保存凭据校验错误对应 `verify-failed`，DNS/TLS 失败对应 `network-error`。启动失败、超时或无法识别的输出归为 `startup-error`。
2. 仅当 `loginStatus: signed-in` 时，才在相同限制和同一私有 HOME 下执行固定的 ACP 短回复测试。其余结果均停在 `stage: login-status`。登录状态通过仍无法确认远端认证或 TLS 成功。
3. 查看 `stage`、`loginStatus`、`keychainAttempts` 和 `cleaned`（私有目录是否已删除，HOME 尚未建好时为 `null`）。RPC 失败还可报告整数 `rpcCode` 和完全匹配白名单的 `rpcMessage` 值 `Authentication required`。不打印原始输出、凭据或 prompt。

2027-01-02 在 macOS 27.3.1 arm64、Agy 1.6.7 上的上一次授权尝试用掉了唯一一次读取（`keychainAttempts: 1`），通过 `initialize` 后在 `session/new` 失败（`stage: session/rpc`），私有目录已清理（`cleaned: true`）。当时尚无登录状态检查，失败原因未确定。该次授权已用尽。

同机第二次授权检查用掉了唯一一次读取，停在 `stage: login-status`、`loginStatus: startup-error`。两次授权均已用尽。随后合成诊断发现 Seatbelt profile 阻断了 Agy 的 DNS/TLS 元数据路径，且未强制使用文件式 token 存储。现在 profile 允许对系统目录和 Agy 安装目录做元数据/存在性检查（不允许读取白名单外的文件内容），Seatbelt 启动也设置 `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`。真实登录仍待新的授权验证。

## 配置

- `backend` 默认 `auto`，Linux 选择 `bwrap`，macOS 选择 `seatbelt`。后端与平台不匹配、架构不支持、探测、启动或清理失败都会拒绝本次运行。不会回退到宿主执行，也不嵌套 `agy --sandbox`。
- `isolation` 默认 `workspace-write`。设为 `empty` 时仅审阅 prompt，不开放项目目录或 shell。ACP 在 bwrap 中使用 `/tmp/review`，在 Seatbelt 中使用每次新建的私有空目录。
- `timeoutMs`：默认 `900000`（正有限数，最大 2147483647，包含启动和响应时间）。
- `providerName`：默认 `fishpond-antigravity`；修改时同步更新 `cordis.patch.yml` 中工具的 `provider`。

默认插件项见 `cordis.patch.yml`。

## 行为与限制

- 每次调用创建新的 Agy ACP 会话，不支持续跑或人工审批；prompt 需直接包含任务和必要上下文，只返回正常结束的非空文本。
- `workspace-write` 仅允许写入指定工作区和私有临时空间。工具策略拒绝写入工作区外、通过链接访问、写入任意大小写的 `.git`、嵌套编排和危险命令，未知工具默认拒绝。
- Linux 挂载工作区，单独只读挂载顶层 `.git`，仅提供 `/bin/sh`。不挂载宿主 HOME、密钥环或 DBus。共享网络命名空间，seccomp 限制为 IPv4/IPv6。
- Seatbelt 对 Agy 和后代进程按路径限制访问，等级为 **restricted**，缺少 bwrap 的挂载与 PID 命名空间。宿主 HOME 内仅放行指定项目、可执行文件和经验证的 Git 元数据的内容读取；为支持 Agy 的 DNS/TLS，允许对系统目录和 Agy 安装目录做文件存在性与元数据查询。linked worktree 须有匹配的 `.git/worktrees/<id>/gitdir` 反向指针，额外只读放行指向的元数据目录。`.git` 写保护忽略大小写。允许 IP 出站和本机回环监听。`sandbox-exec` 已弃用，可用性取决于系统版本。
- 每次调用创建独立 HOME（0700）。宿主以排他方式创建 `.gemini/antigravity-cli/antigravity-oauth-token`（0600），只写本次 OAuth 副本，清零输入缓冲。关闭、取消、超时或启动失败时清理私有目录。Seatbelt 还使用独立的临时目录和应用数据目录。宿主候选 Keychain 条目为服务 `gemini`、账户 `antigravity-unified`，子进程无权访问 Keychain。Seatbelt 启动设置 `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`，使 Agy 读取该私有 HOME 文件而不是 macOS Keychain。Agy 1.6.7 使用合成凭据时在 `session/new` 被拒绝，真实登录尚未验证。
- **网络不限制目的地址。prompt 和项目内容可能发往模型服务，请勿提供凭据或敏感信息。**
- 仅接受 Agy 上报的 `gemini-4-neon-high`、`gemini-4-neon`、`gemini-3.5-flash`、`gemini-3.1-pro`（可带 `google/` 或 `models/` 前缀）。模型或会话不匹配、未知事件、输出超限和异常退出均会失败。

## 许可证

MIT，见 [LICENSE](LICENSE)。
