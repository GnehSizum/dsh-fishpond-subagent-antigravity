import { randomUUID } from 'node:crypto'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  assertUsableCwd, subprocessRunHandle,
  type ResolvedSubagentStartRequest, type SubagentResult, type SubagentRun,
} from '@deepseek-ai/dsh-subagent'
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'
import { toolDecision, permissionOutcome } from './policy.ts'
import { CageError, spawnCagedAgy, type AcpTransport } from './cage.ts'

export const DEFAULT_TIMEOUT_MS = 900_000

export function checkTimeout(value = DEFAULT_TIMEOUT_MS) {
  if (!Number.isFinite(value) || value <= 0 || value > MAX_TIMER_DELAY_MS) throw Error('Invalid timeoutMs')
  return value
}

// Same explicit selection as Fishpond's discussion-room adapter. Do not choose
// another model or infer the active model from the list of available options.
const models = new Set(['gemini-4-neon-high', 'gemini-4-neon', 'gemini-3.5-flash', 'gemini-3.1-pro'])
function gemini(raw: unknown) {
  if (typeof raw !== 'string') return
  const id = raw.toLowerCase().replace(/^(google|models)\//, '')
  if (models.has(id)) return id
}

const ignored = new Set(['available_commands_update', 'usage_update', 'session_info_update', 'agent_thought_chunk'])
type Stage = 'request' | 'cage' | 'initialize' | 'session' | 'prompt' | 'close'
type Category = 'invalid' | 'process' | 'timeout' | 'cancelled' | 'protocol' | 'permission' | 'model' | 'rpc'

function diagnostic(stage: Stage, category: Category) {
  return `Antigravity (stage: ${stage}, category: ${category})`
}

export type Isolation = 'workspace-write' | 'empty'
type Launcher = (signal: AbortSignal, workspace?: string) => Promise<AcpTransport>

export async function startAgyRun(
  request: ResolvedSubagentStartRequest, timeoutMs = DEFAULT_TIMEOUT_MS,
  launch: Launcher = (signal, cwd) => spawnCagedAgy(signal, undefined, cwd), isolation: Isolation = 'workspace-write',
  onRpcError?: (code: number | undefined, message: 'Authentication required' | undefined) => void,
): Promise<SubagentRun> {
  const { signal, prompt } = request
  const workspace = isolation === 'workspace-write' ? request.cwd : undefined
  let text: string
  try {
    checkTimeout(timeoutMs)
    assertUsableCwd('Antigravity', 'cwd', request.cwd)
    if (!Array.isArray(prompt) || !prompt.length) throw Error()
    const parts: string[] = []
    for (const block of prompt) {
      if (block.type !== 'text' || typeof block.text !== 'string' || !block.text.trim()) throw Error()
      parts.push(block.text)
    }
    text = parts.join('\n')
  } catch {
    throw Error(diagnostic('request', 'invalid'))
  }
  if (signal.aborted) throw Error(diagnostic('request', 'cancelled'))

  const id = brandString<SubagentRun['id']>(randomUUID())
  const controller = new AbortController()
  const cancel = () => controller.abort('cancelled')
  signal.addEventListener('abort', cancel, { once: true })
  const timer = setTimeout(() => controller.abort('timeout'), timeoutMs)
  const release = () => {
    clearTimeout(timer)
    signal.removeEventListener('abort', cancel)
  }

  let transport: AcpTransport
  try {
    transport = await launch(controller.signal, workspace)
  } catch (error) {
    release()
    const detail = !controller.signal.aborted && error instanceof CageError ? ' ' + error.message : ''
    throw Error(diagnostic('cage', controller.signal.reason ?? 'process') + detail)
  }
  const { input, output, closed } = transport
  const ready = Promise.withResolvers<void>()
  let stage: Stage = 'initialize'
  let sessionId = ''
  let model = ''
  let message = ''
  let pending = ''
  let size = 0
  let failure: Category | undefined

  function stop(category: Category) {
    if (failure) return
    failure = category
    transport.kill()
  }
  const interrupt = () => stop(controller.signal.reason)
  const ioFailure = () => stop('process')
  function send(frame: object) {
    input.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n')
  }

  function event(line: string) {
    const frame = JSON.parse(line)
    if (frame?.jsonrpc !== '2.0' || stage === 'close') return stop('protocol')
    if ('error' in frame) {
      stop('rpc')
      // Only the manual check opts in. Keep server text and data out of diagnostics.
      onRpcError?.(Number.isSafeInteger(frame.error?.code) ? frame.error.code : undefined,
        frame.error?.message === 'Authentication required' ? 'Authentication required' : undefined)
      return
    }
    const { result, params } = frame
    const permission = frame.method === 'session/request_permission'
    const update = permission ? undefined : params?.update
    if ('method' in frame) {
      if (stage !== 'prompt' || 'result' in frame || params?.sessionId !== sessionId) return stop('protocol')
      if (permission) {
        if (typeof frame.id !== 'string' && !Number.isSafeInteger(frame.id)) return stop('protocol')
      } else if (frame.method !== 'session/update' || 'id' in frame || !update) return stop('protocol')
    } else {
      const expected = stage === 'initialize' ? 1 : stage === 'session' ? 2 : 3
      if (frame.id !== expected || 'params' in frame || !result ||
          typeof result !== 'object' || Array.isArray(result)) return stop('protocol')
      if (stage === 'initialize') {
        if (result.protocolVersion !== 1 || result.agentInfo?.name !== 'Antigravity ACP Server') return stop('protocol')
        stage = 'session'
        return send({ id: 2, method: 'session/new', params: { cwd: transport.cwd, mcpServers: [] } })
      }
      if (stage === 'session') {
        sessionId = result.sessionId
        if (typeof sessionId !== 'string' || !sessionId.trim()) return stop('protocol')
        const selected = gemini(result.models?.currentModelId)
        if (!selected) return stop('model')
        model = selected
      }
    }

    for (const source of [frame, result, params, params?.toolCall, update, update?.content, result?.usage]) {
      for (const report of [source, source?.models, source?._meta]) {
        if (!report || typeof report !== 'object') continue
        if ('sessionId' in report && report.sessionId !== sessionId) return stop('protocol')
        for (const key of ['model', 'modelId', 'currentModelId']) {
          if (key in report && gemini(report[key]) !== model) return stop('model')
        }
      }
    }
    if (stage === 'session') {
      stage = 'prompt'
      send({ id: 3, method: 'session/prompt', params: { sessionId, prompt: [{ type: 'text', text }] } })
      ready.resolve()
    } else if (permission) {
      const outcome = workspace && permissionOutcome(params.toolCall, params.options, workspace)
      send({ id: frame.id, result: { outcome: outcome ?? { outcome: 'cancelled' } } })
      if (!outcome) stop('permission')
    } else if (update) {
      if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
        if (!workspace || toolDecision(update, workspace) === 'deny') return stop('permission')
        return
      }
      if (ignored.has(update.sessionUpdate)) return
      if (update.sessionUpdate !== 'agent_message_chunk' || update.content?.type !== 'text' ||
          typeof update.content.text !== 'string') return stop('protocol')
      message += update.content.text
    } else {
      if (result.stopReason !== 'end_turn' || !message.trim()) return stop('protocol')
      stage = 'close'
      input.end()
    }
  }

  const decoder = new TextDecoder('utf-8', { fatal: true })
  function receive(chunk: Buffer) {
    if (failure) return
    try {
      size += chunk.length
      if (size > 2_000_000) return stop('protocol')
      const lines = (pending + decoder.decode(chunk, { stream: true })).split('\n')
      pending = lines.pop()!
      for (const line of lines) {
        if (failure) break
        event(line)
      }
    } catch { stop('protocol') }
  }

  // A valid end_turn is provisional until EOF. Reject trailing frames, a
  // truncated UTF-8 sequence, unsuccessful exit or failed HOME cleanup.
  const result = closed.catch(() => false).then((clean): SubagentResult => {
    release()
    controller.signal.removeEventListener('abort', interrupt)
    input.off('error', ioFailure)
    output.off('error', ioFailure).off('data', receive)
    if (!clean) failure ??= 'process'
    try {
      if (stage !== 'close' || pending || decoder.decode()) failure ??= 'protocol'
    } catch { failure ??= 'protocol' }
    if (failure) {
      const startup = stage === 'initialize' && failure === 'process' && transport.backend === 'seatbelt'
      const detail = diagnostic(stage, failure) + (startup ? ' Seatbelt profile or agy acp startup failed' : '')
      ready.reject(Error(detail))
      return { output: [], stopReason: failure === 'cancelled' ? 'aborted' : 'error', diagnostic: detail }
    }
    return { output: [{ type: 'text', text: message }], stopReason: 'completed' }
  })

  input.on('error', ioFailure)
  output.on('error', ioFailure).on('data', receive)
  controller.signal.addEventListener('abort', interrupt, { once: true })
  if (controller.signal.aborted) interrupt()
  else {
    try { send({ id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } }) }
    catch { ioFailure() }
  }
  await ready.promise
  return subprocessRunHandle({
    id, result, signal, onAbort: cancel, requestCancel: cancel,
    teardown: async () => { await result },
  })
}
