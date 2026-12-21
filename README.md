# dsh-fleet-subagent-antigravity

DSH 0.3.0-rc.4 的本地一次性 Antigravity 子智能体。Cordis 补丁注册 provider `fleet-antigravity` 和工具 `subagent_antigravity`，使用 `maxDepth: provider-managed`。

## 使用前

- 需要 Linux x86_64、Node.js ≥ 24 和支持用户命名空间、fd 绑定及 seccomp 的 `/usr/bin/bwrap`。
- `~/.local/bin/agy` 需支持 ACP，文件必须归当前用户所有、非空、可读可执行、无链接或特殊权限位，组和其他用户不可写。
- 安装 `/usr/bin/secret-tool`，在宿主机执行 `agy login`，使用个人 Google 账号登录。宿主进程需能通过当前用户的 Secret Service 读取登录记录。

调用工具时，把问题和必要上下文直接写入 prompt。只接受非空文本块，多块之间加换行。子智能体不继承父会话，无法读取工作区。每次调用创建独立会话，不支持续跑、工具调用或人工审批。

## 隔离与失败处理

沿用 Fleet Agy 个人 OAuth 桥。宿主只查询 `service=gemini`、`username=antigravity`，将结果写入本次临时 HOME（0700）中的 `.gemini/antigravity-cli/antigravity-oauth-token`（0600）。不读 ADC，登录失效时不回退。子进程关闭后删除临时 HOME。

在 bwrap 只读空笼中运行 `/agy acp`。宿主 cwd 仅供 DSH 校验，笼内固定使用 `/tmp/review`。不挂载宿主仓库、用户 HOME、密钥环或 DBus。只读绑定程序及必要的系统库、DNS 配置和证书。临时目录和本次 HOME 可写。空笼共享网络，seccomp 限制新建套接字为 IPv4/IPv6。**prompt 会通过 Agy 发往模型服务**，请勿传入凭据等敏感信息。

仅接受 Agy 报告的当前模型 `gemini-4-neon-high`、`gemini-4-neon`、`gemini-3.5-flash` 或 `gemini-3.1-pro`，允许 `google/`、`models/` 前缀。插件不切换模型。模型不符、权限请求、工具事件、未知事件、ACP 输出超过 2,000,000 字节或异常退出均会失败。只返回正常结束的非空文本，失败诊断只包含固定阶段和类别。

可选配置 `timeoutMs` 默认为 900000 毫秒，必须是正有限数且不超过 2147483647，包含启动和响应时间。取消或超时会终止进程组并等待关闭。修改 `providerName` 时需同步工具的 `provider`。

## 离线验证

本地依赖就绪后运行 `npm run check`，依次执行 `npm run typecheck`、`npm test` 和 `npm run build`。测试使用模拟凭据、进程和 ACP 数据流，不启动真实 bwrap、secret-tool 或 Agy。构建入口为 `lib/index.js`。真实环境的登录、空笼兼容性和模型调用由 Fleet 根执行者后续冒烟验证。
