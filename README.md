# dsh-fleet-subagent-antigravity

DSH 0.3.0-rc.4 的本地一次性 Antigravity 子智能体。Cordis 补丁注册 provider `fleet-antigravity` 和工具 `subagent_antigravity`，使用 `maxDepth: provider-managed`。

## 使用前

- 需要 Linux x86_64、Node.js ≥ 24 和支持用户命名空间、fd 绑定及 seccomp 的 `/usr/bin/bwrap`。
- `~/.local/bin/agy` 需支持 ACP，文件必须归当前用户所有、非空、可读可执行、无链接或特殊权限位，组和其他用户不可写。
- 安装 `/usr/bin/secret-tool`，在宿主机执行 `agy login`，使用个人 Google 账号登录。宿主进程需能通过当前用户的 Secret Service 读取登录记录。

调用工具时，把问题和必要上下文直接写入 prompt。只接受非空文本块，多块之间加换行。子智能体不继承父会话。每次调用创建独立会话，不支持续跑或人工审批，只返回 Agy 最终文本。无需生成 Fleet 报告或提交 Git。

## 工作区与权限

**默认值已改为 `isolation: workspace-write`**。未配置此项的调用也能直接修改文件。工作区读写能力与 Codex 子智能体基本对标，Agy 仍在 bwrap 中运行。若只需审阅 prompt，请在插件配置中设置 `isolation: empty`。

- `workspace-write` 将 `request.cwd` 通过 fd 读写挂载到笼内同一路径，作为进程和 ACP 会话的工作目录。根目录已有的 `.git` 文件或目录用只读 fd 覆盖，不额外挂载 Git 共享目录或其他仓库。改动直接落盘，任务失败或取消不会回滚。
- 工作区必须是规范的绝对目录。拒绝系统根目录、宿主 HOME 及其上级、与笼内运行环境冲突的目录、符号链接别名、异常的 `.git` 和包含嵌套挂载的目录。启动时检查挂载表，不递归扫描仓库。请指定可信、独立的项目目录，避免将其他仓库、敏感文件或指向外部文件的硬链接放入其中。
- ACP 只为能确认在工作区内的文件读写和有限的字面量命令选择 `allow_once`。禁止工作区外写入、写入任何 `.git` 路径、经符号链接访问、嵌套编排和危险命令。未知工具和需要审查的操作因没有 judge 默认拒绝，选择 `reject_once`。缺少对应单次选项时返回 `cancelled`，不授权永久选项。明确越界的工具事件会终止会话。
- 笼内只读挂载 `/bin/sh`，设置 `PATH=/bin`。即使策略允许 `pwd`、`git status`、`touch file` 等命令，也不保证外部程序可用。宿主工具链不会随工作区挂载。
- `empty` 只校验宿主 cwd 可用性，笼内固定使用 `/tmp/review`，不挂载工作区或 shell。工具调用、工具更新或权限请求都会导致失败。

## 隔离与失败处理

沿用 Fleet Agy 个人 OAuth 桥。宿主只查询 `service=gemini`、`username=antigravity`，将结果写入本次临时 HOME（0700）中的 `.gemini/antigravity-cli/antigravity-oauth-token`（0600）。不读 ADC，登录失效时不回退。子进程关闭后删除临时 HOME。

两种模式都在 bwrap 中运行 `/agy acp`，不挂载宿主 HOME、密钥环或 DBus。只读绑定程序及必要的系统库、DNS 配置和证书。临时目录和本次 HOME 可写。共享网络命名空间，seccomp 限制新建套接字为 IPv4/IPv6。**prompt 和 Agy 读取的工作区内容可能发往模型服务**，请勿提供凭据等敏感信息。

仅接受 Agy 报告的当前模型 `gemini-4-neon-high`、`gemini-4-neon`、`gemini-3.5-flash` 或 `gemini-3.1-pro`，允许 `google/`、`models/` 前缀。插件不切换模型。模型不符、会话不匹配、未知事件、ACP 输出超过 2,000,000 字节或异常退出均会失败。只返回正常结束的非空文本，失败诊断只包含固定阶段和类别。

可选配置 `timeoutMs` 默认为 900000 毫秒，必须是正有限数且不超过 2147483647，包含启动和响应时间。取消或超时会终止进程组并等待关闭。修改 `providerName` 时需同步工具的 `provider`。

## 离线验证

本地依赖就绪后运行 `npm run check`，依次执行 `npm run typecheck`、`npm test` 和 `npm run build`。测试使用模拟凭据、进程和 ACP 数据流，不启动真实 bwrap、secret-tool 或 Agy。构建入口为 `lib/index.js`。真实环境的登录、两种模式的挂载与工具兼容性和模型调用由 Fleet 根执行者后续冒烟验证。
