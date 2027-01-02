// Manual host check only. Never include a real credential lookup in the Vitest suite.
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { closeSync, existsSync } from 'node:fs'
import { createServer } from 'node:net'
import { userInfo } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { ResolvedSubagentStartRequest } from '@deepseek-ai/dsh-subagent'
import { launchSeatbelt, openAgy, resolveBackend, seatbeltCommand } from '../src/cage.ts'
import { keychainToken, privateHome, type TokenProvider } from '../src/oauth.ts'
import { startAgyRun } from '../src/run.ts'
import { probeSeatbelt, sandboxExec } from '../src/seatbelt.ts'

type LoginStatus = 'signed-in' | 'not-signed-in' | 'expired-or-revoked' | 'verify-failed' | 'network-error' | 'unrecognized-format' | 'parse-error' | 'startup-error'

export function classifyLogin(code: number | null, output: string): LoginStatus {
  if (code === null) return 'startup-error'
  if (/failed to unmarshal token/i.test(output)) return 'parse-error'
  if (/unrecognized saved credential format/i.test(output)) return 'unrecognized-format'
  if (/expired or revoked/i.test(output)) return 'expired-or-revoked'
  if (/\bnot (?:signed|logged) in\b/i.test(output)) return 'not-signed-in'
  if (/no such host|tls: failed to verify certificate|SecPolicyCreateSSL/i.test(output)) return 'network-error'
  if (/could not verify saved credentials/i.test(output)) return 'verify-failed'
  // `agy login --status` is documented to exit 0 iff signed in. Do not make
  // success depend on one localized presentation string.
  if (code === 0) return 'signed-in'
  return 'startup-error'
}

function probeLogin(signal: AbortSignal, { args, cwd, env }: ReturnType<typeof seatbeltCommand>) {
  // Replace only the ACP subcommand. No workspace, host environment or security executable.
  return new Promise<LoginStatus>(resolve => {
    const child = execFile(sandboxExec, [...args.slice(0, -1), 'login', '--status'], {
      cwd, env, signal, timeout: 10_000, killSignal: 'SIGKILL', maxBuffer: 16_384, encoding: 'buffer',
    }, (error, stdout, stderr) => {
      const code = !error ? 0 : typeof error.code === 'number' ? error.code : null
      const status = classifyLogin(code, stdout + '\n' + stderr)
      stdout.fill(0)
      stderr.fill(0)
      resolve(status)
    })
    child.stdin?.end()
  })
}

export async function diagnose(args: string[], signal: AbortSignal, provider: TokenProvider) {
  let stage = 'platform'
  let keychainAttempts = 0
  let loginStatus: LoginStatus | undefined
  let privateRoot: string | undefined
  let rpcCode: number | undefined
  let rpcMessage: 'Authentication required' | undefined
  let launched = false

  async function prompt(binary: string, fd: number, home: Awaited<ReturnType<typeof privateHome>>) {
    stage = 'cage'
    const run = await startAgyRun({
      cwd: process.cwd(), signal, parent: {} as ResolvedSubagentStartRequest['parent'],
      prompt: [{ type: 'text', text: 'Reply with only OK. Do not use tools or change files.' }],
    }, 60_000, async (s, workspace) => {
      s.throwIfAborted()
      if (workspace !== undefined) throw Error()
      const transport = await launchSeatbelt(binary, fd, home)
      launched = true // The transport now owns cleanup, including failed initialize/session.
      stage = 'initialize'
      return transport
    }, 'empty', (code, message) => {
      rpcCode = code
      rpcMessage = message
    })
    try {
      stage = 'prompt'
      const result = await run.result
      if (result.stopReason !== 'completed') throw Error(result.diagnostic)
      const [reply] = result.output
      if (reply?.type !== 'text' || reply.text.trim() !== 'OK') throw Error()
    } finally { await run.dispose() }
    stage = 'completed'
  }

  async function check() {
    resolveBackend('seatbelt')
    stage = 'seatbelt'
    const binary = join(userInfo().homedir, '.local/bin/agy')
    const fd = openAgy(binary)
    try {
      const version = await probeSeatbelt(signal, binary)
      stage = 'agy-version'
      if (version !== '1.6.7') throw Error()

      stage = 'loopback'
      const server = createServer(socket => socket.end())
      try {
        server.listen(0, '127.0.0.1')
        await once(server, 'listening')
      } finally { server.close() }
      if (!args.length) {
        stage = 'preflight-only'
        return
      }
      stage = 'arguments'
      if (args.length !== 1 || args[0] !== '--live') throw Error()

      const home = await privateHome(signal, async abort => {
        if (keychainAttempts) throw Error()
        stage = 'keychain'
        keychainAttempts++
        const bytes = await provider(abort)
        stage = 'private-home'
        return bytes
      })
      privateRoot = home.root
      try {
        stage = 'login-status'
        loginStatus = 'startup-error'
        loginStatus = await probeLogin(signal, seatbeltCommand(binary, fd, home))
        if (loginStatus === 'signed-in') await prompt(binary, fd, home)
      } finally {
        try { closeSync(home.fd) } finally { if (!launched) home.cleanup() }
      }
    } finally { closeSync(fd) }
  }

  try {
    await check()
  } catch (error) {
    // Only surface known protocol labels. Never log errors, frames or model text.
    const match = error instanceof Error && /^Antigravity \(stage: (initialize|session|prompt|close), category: (process|timeout|cancelled|protocol|permission|model|rpc)\)/.exec(error.message)
    if (match) stage = match[1] + '/' + match[2]
  }
  const cleaned = privateRoot ? !existsSync(privateRoot) : null
  return { stage, loginStatus, rpcCode, rpcMessage, keychainAttempts, cleaned }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const controller = new AbortController()
  for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    process.once(name, () => controller.abort())
  }
  const report = await diagnose(process.argv.slice(2), controller.signal, keychainToken)
  if (report.stage !== 'preflight-only' && (report.stage !== 'completed' || !report.cleaned)) process.exitCode = 1
  console.log(JSON.stringify(report))
}
