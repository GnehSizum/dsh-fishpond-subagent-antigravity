// Manual host check only. Never include a real credential lookup in the Vitest suite.
import { once } from 'node:events'
import { closeSync, existsSync } from 'node:fs'
import { createServer } from 'node:net'
import { userInfo } from 'node:os'
import { dirname, join } from 'node:path'
import type { ResolvedSubagentStartRequest } from '@deepseek-ai/dsh-subagent'
import { openAgy, spawnCagedAgy } from '../src/cage.ts'
import { keychainToken } from '../src/oauth.ts'
import { startAgyRun } from '../src/run.ts'
import { probeSeatbelt } from '../src/seatbelt.ts'

const controller = new AbortController()
const { signal } = controller
for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
  process.once(name, () => controller.abort())
}

let stage = 'platform'
let keychainAttempts = 0
let privateRoot: string | undefined

async function check() {
  if (process.platform !== 'darwin') throw Error()
  stage = 'seatbelt'
  const binary = join(userInfo().homedir, '.local/bin/agy')
  const fd = openAgy(binary)
  try {
    const version = await probeSeatbelt(signal, binary)
    stage = 'agy-version'
    if (version !== '1.6.7') throw Error()
  } finally { closeSync(fd) }

  stage = 'loopback'
  const server = createServer(socket => socket.end())
  try {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
  } finally { server.close() }
  if (process.argv.length === 2) {
    stage = 'preflight-only'
    return
  }
  stage = 'arguments'
  if (process.argv.length !== 3 || process.argv[2] !== '--live') throw Error()

  stage = 'cage'
  const run = await startAgyRun({
    cwd: process.cwd(), signal, parent: {} as ResolvedSubagentStartRequest['parent'],
    prompt: [{ type: 'text', text: 'Reply with only OK. Do not use tools or change files.' }],
  }, 60_000, async (s, workspace) => {
    if (workspace !== undefined) throw Error()
    const transport = await spawnCagedAgy(s, async abort => {
      if (keychainAttempts) throw Error()
      stage = 'keychain'
      keychainAttempts++
      const bytes = await keychainToken(abort)
      stage = 'private-home'
      return bytes
    }, undefined, 'seatbelt')
    privateRoot = dirname(transport.cwd)
    stage = 'initialize'
    return transport
  }, 'empty')
  try {
    stage = 'prompt'
    const result = await run.result
    if (result.stopReason !== 'completed') throw Error(result.diagnostic)
    const [reply] = result.output
    if (reply?.type !== 'text' || reply.text.trim() !== 'OK') throw Error()
    stage = 'completed'
  } finally { await run.dispose() }
}

try {
  await check()
} catch (error) {
  // Only surface known protocol labels. Never log errors, frames or model text.
  const match = error instanceof Error && /^Antigravity \(stage: (initialize|session|prompt|close), category: (process|timeout|cancelled|protocol|permission|model|rpc)\)/.exec(error.message)
  if (match) stage = match[1] + '/' + match[2]
  process.exitCode = 1
}
const cleaned = privateRoot ? !existsSync(privateRoot) : null
if (cleaned === false) process.exitCode = 1
console.log(JSON.stringify({ stage, keychainAttempts, cleaned }))
