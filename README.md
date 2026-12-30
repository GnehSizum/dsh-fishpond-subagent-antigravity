# dsh-fishpond-subagent-antigravity

<p align="center"><img src="icon.svg" alt="Fishpond Antigravity subagent logo" width="96" /></p>

<p align="center"><img src="https://img.shields.io/badge/DSH-0.4.0--rc.1-blue?style=flat" alt="DSH" /> <img src="https://img.shields.io/badge/Node.js-24%2B-3c873a?style=flat" alt="Node.js" /> <img src="https://img.shields.io/badge/platform-Linux%20x86__64-0f766e?style=flat" alt="Platform" /> <img src="https://img.shields.io/badge/isolation-bwrap-6b46c1?style=flat" alt="Isolation" /> <img src="https://img.shields.io/badge/license-MIT-green?style=flat" alt="License" /></p>

<p align="center"><a href="README.md">English</a> | <a href="README.zh-CN.md">简体中文</a></p>

A local one-shot Antigravity (Agy) subagent for DSH `0.4.0-rc.2`. It registers provider `fishpond-antigravity` and tool `subagent_antigravity` (`maxDepth: provider-managed`).

## Requirements

- Linux x86_64, Node.js 24+, and `/usr/bin/bwrap` with user namespaces, fd binding, and seccomp.
- A user-installed `/usr/local/bin/agy` with ACP support (owned by the current user, executable, non-empty, no symlink or special bits).
- `/usr/bin/secret-tool` and a host-side `agy login` personal Google OAuth session readable by the DSH user.

## Build and install

```sh
npm install --no-package-lock --ignore-scripts
npm run check   # typecheck, tests, build -> lib/index.js
```

Add the built directory with the DSH plugin manager or `dsh plugin --profile <name> add <absolute-plugin-path>`. Tests use mock credentials/processes/ACP and do not start bwrap, secret-tool, or Agy.

## Configuration

- `isolation`: defaults to `workspace-write`; set `empty` for prompt-only review (bwrap uses `/tmp/review` with no workspace or shell).
- `timeoutMs`: defaults to `900000` (positive finite, max 2147483647, including startup and response).
- `providerName`: defaults to `fishpond-antigravity`; update the tool `provider` in `cordis.patch.yml` if changed.

See `cordis.patch.yml` for the default plugin entry.

## Behavior and limits

- Each call creates a fresh Agy ACP session; no resume or manual approvals. The prompt must contain the task and necessary context; only the final non-empty text is returned.
- In `workspace-write`, `request.cwd` is mounted read-write inside bwrap and `.git` is protected read-only. Writes outside the workspace, to `.git`, via symlinks, nested orchestration, and dangerous commands are rejected; unknown tools are denied by default.
- The host HOME, keyring, and DBus are not mounted. A private temporary HOME (0700) holds the OAuth copy (0600) and is removed on close. Only `/bin/sh` is mounted (`PATH=/bin`); the network namespace is shared and seccomp allows IPv4/IPv6 sockets. **Prompt and workspace content may be sent to the model service; do not include credentials or secrets.**
- Only Agy-reported models `gemini-4-neon-high`, `gemini-4-neon`, `gemini-3.5-flash`, or `gemini-3.1-pro` are accepted (optional `google/` or `models/` prefix). Model mismatch, session mismatch, unknown events, oversized output, and abnormal exit fail closed.

## License

MIT. See [LICENSE](LICENSE).
