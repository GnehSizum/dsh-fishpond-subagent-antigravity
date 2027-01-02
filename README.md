# dsh-fishpond-subagent-antigravity

<p align="center"><img src="icon.svg" alt="Fishpond Antigravity subagent logo" width="96" /></p>

<p align="center"><img src="https://img.shields.io/badge/DSH-0.4.0--rc.1-blue?style=flat" alt="DSH" /> <img src="https://img.shields.io/badge/Node.js-24%2B-3c873a?style=flat" alt="Node.js" /> <img src="https://img.shields.io/badge/platform-Linux%20%7C%20macOS-0f766e?style=flat" alt="Platform" /> <img src="https://img.shields.io/badge/isolation-bwrap%20%7C%20Seatbelt-6b46c1?style=flat" alt="Isolation" /> <img src="https://img.shields.io/badge/license-MIT-green?style=flat" alt="License" /></p>

<p align="center"><a href="README.md">English</a> | <a href="README.zh-CN.md">简体中文</a></p>

A local one-shot Antigravity (Agy) subagent for DSH `0.4.0-rc.2`. It registers provider `fishpond-antigravity` and tool `subagent_antigravity` (`maxDepth: provider-managed`).

## Requirements

- Node.js 24+ and an ACP-capable `~/.local/bin/agy` owned by the current user. It must be executable, non-empty and single-linked, with no symlinks, special bits or group/other write access.
- **Linux x86_64** uses `/usr/bin/bwrap` with user namespaces, fd binding and seccomp. The host needs `/usr/bin/secret-tool` and an `agy login` personal Google OAuth session (service `gemini`, account `antigravity`).
- **macOS arm64/x64** requires `/usr/bin/sandbox-exec` and a working default-deny profile. **The provider currently refuses macOS runs** until real OAuth and TLS in a private HOME are verified through a complete ACP prompt. Selecting Seatbelt explicitly keeps this check in place.

## Build and install

```sh
npm install --no-package-lock --ignore-scripts
npm run check   # typecheck, tests, build -> lib/index.js
```

Add the built directory with the DSH plugin manager or `dsh plugin --profile <name> add <absolute-plugin-path>`. Tests use synthetic credentials and fake ACP. On macOS they run real `sandbox-exec` processes and a loopback listener. Run them outside any parent sandbox that forbids applying a profile. No test needs a login or reads real credentials. Linux-only bwrap tests use mocks.

For manual verification on a trusted macOS host, `node tests/seatbelt-live.ts` checks Seatbelt, Agy 1.6.7 and loopback without accessing Keychain. Only with explicit authorization, run `node tests/seatbelt-live.ts --live` once. It repeats preflight, attempts one Keychain lookup and requests a fixed short reply in an empty session. It prints only the stage, lookup count and cleanup status. If the count is 1, do not retry under the same authorization. This check does not enable the provider. On 2027-01-02, a single authorized `--live` attempt on macOS 27.3.1 arm64 with Agy 1.6.7 used its one Keychain lookup (`keychainAttempts: 1`), passed `initialize` but failed at `session/new` (`stage: session/rpc`), cleaned the private tree (`cleaned: true`) and did not enable the provider. Do not retry under the same authorization.

## Configuration

- `backend` defaults to `auto`, selecting `bwrap` on Linux and `seatbelt` on macOS. An incompatible backend, unsupported platform or architecture, failed probe, startup or cleanup fails the run. There is no host fallback or nested `agy --sandbox`.
- `isolation` defaults to `workspace-write`. Use `empty` for prompt-only review without project access or a shell. ACP uses `/tmp/review` in bwrap and a fresh private directory in Seatbelt.
- `timeoutMs`: defaults to `900000` (positive finite, max 2147483647, including startup and response).
- `providerName`: defaults to `fishpond-antigravity`; update the tool `provider` in `cordis.patch.yml` if changed.

See `cordis.patch.yml` for the default plugin entry.

## Behavior and limits

- Each call creates a fresh Agy ACP session; no resume or manual approvals. The prompt must contain the task and necessary context; only the final non-empty text is returned.
- In `workspace-write`, only the selected workspace and private scratch space are writable. Tool decisions reject writes outside the workspace, through links or to any case variant of `.git`. Nested orchestration and dangerous commands are rejected. Unknown tools are denied by default.
- Linux binds the workspace and protects its top-level `.git` with a read-only mount. It exposes only `/bin/sh` for shell commands. The host HOME, keyring and DBus are not mounted. The network namespace is shared with IPv4/IPv6 socket filtering.
- Seatbelt provides **restricted**, path-based access for Agy and its descendants. It lacks bwrap's mount and PID namespaces. The profile denies host HOME access apart from the selected project, executable and validated Git metadata. A linked worktree must have a matching back-reference in `.git/worktrees/<id>/gitdir`. Only the referenced metadata directory is additionally readable. The profile protects `.git` case-insensitively. It allows outbound IP and local loopback listeners. Availability depends on macOS and its deprecated `sandbox-exec`.
- Each call uses a private HOME (0700). The host writes only the per-call OAuth copy at `.gemini/antigravity-cli/antigravity-oauth-token` (exclusive creation, 0600), clears the input buffer and removes the private tree after close, cancellation, timeout or launch failure. Seatbelt also uses private temp and app data directories. Its candidate host lookup targets Keychain service `gemini`, account `antigravity-unified`. The child has no Keychain access. Synthetic credentials reached `session/new` on Agy 1.6.7 and were rejected. Real sign-in remains unverified.
- **Network destinations are unrestricted. Prompt and project content may reach the model service. Keep secrets out of both.**
- Only Agy-reported models `gemini-4-neon-high`, `gemini-4-neon`, `gemini-3.5-flash`, or `gemini-3.1-pro` are accepted (optional `google/` or `models/` prefix). Model mismatch, session mismatch, unknown events, oversized output, and abnormal exit fail closed.

## License

MIT. See [LICENSE](LICENSE).
