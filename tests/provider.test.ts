import { getEventListeners } from 'node:events'
import { readFileSync } from 'node:fs'
import { PassThrough } from 'node:stream'
import type { Context } from '@deepseek-ai/cordis'
import {
  NO_START_CAPABILITIES, type ResolvedSubagentStartRequest, type SubagentProvider,
} from '@deepseek-ai/dsh-subagent'
import { expect, it, vi } from 'vitest'
import { apply, Config, name } from '../src/index.ts'
import { startAgyRun } from '../src/run.ts'

function register(config: Config) {
  let provider!: SubagentProvider
  apply({
    subagents: { registerProvider: (p: SubagentProvider) => { provider = p } },
  } as unknown as Context, config)
  return provider
}

it('registers a fresh one-shot provider and the matching tool', () => {
  expect(name).toBe('dsh-fleet-subagent-antigravity')
  expect(Config({})).toMatchObject({ providerName: 'fleet-antigravity', timeoutMs: 900000 })
  const provider = register({})
  expect(provider.name).toBe('fleet-antigravity')
  expect(provider.capabilities).toBe(NO_START_CAPABILITIES)
  expect(provider.inheritsParentContext).toBe(false)
  expect(provider.continuable).toBeUndefined()
  expect(provider.start).toBeTypeOf('function')
  expect(register(Config({ providerName: 'custom' })).name).toBe('custom')
  expect(() => register({ providerName: ' ' })).toThrow()
  for (const timeoutMs of [0, -1, NaN, Infinity, 2147483648]) {
    expect(() => register({ timeoutMs })).toThrow('timeoutMs')
  }
  const patch = readFileSync('cordis.patch.yml', 'utf8')
  expect(patch.match(/- id: .+/g)).toEqual(['- id: fleet-subagent-antigravity', '- id: tool-fleet-subagent-antigravity'])
  for (const field of [`name: '${name}'`, "name: '@deepseek-ai/dsh-tool-subagent'", 'provider: fleet-antigravity',
    'toolName: subagent_antigravity', 'maxDepth: provider-managed']) expect(patch).toContain(field)
})

const hello = { id: 1, result: { protocolVersion: 1, agentInfo: { name: 'Antigravity ACP Server' } } }
const session = { id: 2, result: { sessionId: 's', models: { currentModelId: 'google/gemini-4-neon-high' } } }
const end = { id: 3, result: { stopReason: 'end_turn' } }
function update(sessionUpdate: string, content?: object, sessionId = 's') {
  return { method: 'session/update', params: { sessionId, update: { sessionUpdate, content } } }
}
const chunk = (text: string) => update('agent_message_chunk', { type: 'text', text })

function fixture(replies: object[] = [hello, session], autoClose = true) {
  const controller = new AbortController()
  const request: ResolvedSubagentStartRequest = {
    parent: {} as ResolvedSubagentStartRequest['parent'], signal: controller.signal, cwd: process.cwd(),
    prompt: [{ type: 'text', text: 'context' }, { type: 'text', text: 'task' }],
  }
  const input = new PassThrough()
  const output = new PassThrough()
  const frames: object[] = []
  const closed = Promise.withResolvers<boolean>()
  const kill = vi.fn(() => { if (autoClose) closed.resolve(false) })
  const launch = vi.fn(async () => ({ input, output, kill, closed: closed.promise }))
  const start = (timeoutMs = 5000) => startAgyRun(request, timeoutMs, launch)
  function send(frame: object) {
    output.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n')
  }
  input.on('data', data => {
    const frame = JSON.parse(data)
    frames.push(frame)
    const reply = replies[frames.length - 1]
    if (reply) queueMicrotask(() => send(reply))
  })
  function released() {
    expect(getEventListeners(request.signal, 'abort')).toHaveLength(0)
    expect(input.listenerCount('error')).toBe(0)
    expect(output.listenerCount('data')).toBe(0)
    expect(output.listenerCount('error')).toBe(0)
  }
  return { request, controller, launch, start, frames, send, output, input, kill, close: closed.resolve, released }
}

it('sends only text to a new empty session, ignores metadata and thoughts, and decodes split UTF-8', async () => {
  const f = fixture()
  const run = await f.start()
  expect(f.frames).toEqual([
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } },
    { jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: '/tmp/review', mcpServers: [] } },
    { jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId: 's', prompt: [{ type: 'text', text: 'context\ntask' }] } },
  ])
  for (const kind of ['available_commands_update', 'usage_update', 'session_info_update', 'agent_thought_chunk']) {
    f.send(update(kind, { type: 'text', text: 'hidden' }))
  }
  const data = Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...chunk('你好') }) + '\n')
  const index = data.indexOf('你') + 1
  f.output.write(data.subarray(0, index))
  f.output.write(data.subarray(index))
  f.send(chunk('!'))
  f.send(end)
  expect(f.input.writableEnded).toBe(true)
  f.close(true)
  expect(await run.result).toEqual({ stopReason: 'completed', output: [{ type: 'text', text: '你好!' }] })
  await run.dispose()
  expect(f.kill).not.toHaveBeenCalled()
  f.released()
})

it.each([
  ['tool', update('tool_call')], ['tool-update', update('tool_call_update')], ['unknown', update('future')],
  ['other session', update('usage_update', {}, 'other')], ['image', update('agent_message_chunk', { type: 'image' })],
  ['changed model', update('usage_update', { _meta: { modelId: 'gemini-3.1-pro' } })],
  ['rpc', { id: 3, error: { message: '/private/fake' } }], ['wrong id', { ...end, id: '3' }],
  ['wrong version', { ...end, jsonrpc: '1.0' }], ['stop reason', { id: 3, result: { stopReason: 'max_tokens' } }],
  ['unexpected method', { method: 'fs/read_text_file', id: 9 }],
  ['permission', { method: 'session/request_permission', id: 'ask', params: { sessionId: 's' } }],
] as const)('fails closed on %s without returning private details', async (label, frame) => {
  const f = fixture()
  const run = await f.start()
  f.send(chunk('/private/fake'))
  f.send(frame)
  const result = await run.result
  expect(result).toEqual({ stopReason: 'error', output: [], diagnostic: expect.stringMatching(
    /^Antigravity \(stage: prompt, category: (protocol|permission|model|rpc)\)$/,
  ) })
  if (label === 'permission') expect(f.frames.at(-1)).toEqual({
    jsonrpc: '2.0', id: 'ask', result: { outcome: { outcome: 'cancelled' } },
  })
  expect(f.kill).toHaveBeenCalledTimes(1)
  f.released()
})

it.each(['malformed', 'blank', 'late', 'partial', 'exit', 'stream'] as const)('rejects %s output', async scenario => {
  const f = fixture()
  const run = await f.start()
  if (scenario === 'malformed') f.output.write('{broken\n')
  else if (scenario === 'stream') f.output.emit('error', Error('/private/fake'))
  else {
    f.send(chunk(scenario === 'blank' ? ' ' : 'ok'))
    f.send(end)
    if (scenario === 'late') f.send(update('tool_call'))
    if (scenario === 'partial') f.output.write('{')
    f.close(scenario !== 'exit')
  }
  expect(await run.result).toMatchObject({ stopReason: 'error', output: [] })
  f.released()
})

it.each([
  [{ id: 1, result: { ...hello.result, protocolVersion: 2 } }],
  [{ id: 1, result: { ...hello.result, agentInfo: { name: 'wrong' } } }],
  [hello, { id: 2, result: { ...session.result, sessionId: ' ' } }],
  [hello, { id: 2, result: { sessionId: 's' } }],
  [hello, { id: 2, result: { sessionId: 's', models: { currentModelId: 'gemini-4-fallback' } } }],
  [hello, { id: 2, error: { message: 'fake secret' } }],
  [hello, hello],
].map(replies => ({ replies })))('rejects invalid startup before prompt %#', async ({ replies }) => {
  const f = fixture(replies)
  await expect(f.start()).rejects.toThrow(/^Antigravity \(stage: (initialize|session), category: (protocol|model|rpc)\)$/)
  expect(f.frames.length).toBeLessThan(3)
  expect(f.kill).toHaveBeenCalledOnce()
  f.released()
})

it('validates cwd, prompt and cancellation before launch and sanitizes launch errors', async () => {
  const f = fixture()
  for (const prompt of [[], [{ type: 'image' }], [{ type: 'text', text: ' ' }], [...f.request.prompt, { type: 'text', text: '' }]]) {
    await expect(startAgyRun({ ...f.request, prompt } as ResolvedSubagentStartRequest, 20, f.launch)).rejects.toThrow('request')
  }
  await expect(startAgyRun({ ...f.request, cwd: 'relative' }, 20, f.launch)).rejects.toThrow('request')
  await expect(startAgyRun(f.request, 500, async () => { throw Error('/private/fake') }))
    .rejects.toThrow(/^Antigravity \(stage: cage, category: process\)$/)
  f.controller.abort()
  await expect(f.start()).rejects.toThrow('cancelled')
  expect(f.launch).not.toHaveBeenCalled()
  f.released()
})

it('times out before publication and rolls back', async () => {
  const f = fixture([])
  await expect(f.start(20)).rejects.toThrow('timeout')
  expect(f.kill).toHaveBeenCalledOnce()
  f.released()
})

it.each(['timeout', 'abort', 'dispose'])('%s kills once, waits for close and removes listeners', async mode => {
  const f = fixture(undefined, false)
  const run = await f.start(mode === 'timeout' ? 20 : 5000)
  if (mode === 'timeout') await vi.waitFor(() => expect(f.kill).toHaveBeenCalled())
  if (mode === 'abort') f.controller.abort('private')
  const dispose = run.dispose()
  expect(run.dispose()).toBe(dispose)
  expect(f.kill).toHaveBeenCalledOnce()
  let settled = false
  void dispose.then(() => { settled = true })
  await new Promise(resolve => setImmediate(resolve))
  expect(settled).toBe(false)
  f.close(false)
  await dispose
  const result = await run.result
  expect(result.stopReason).toBe(mode === 'timeout' ? 'error' : 'aborted')
  expect(result.diagnostic).toContain(mode === 'timeout' ? 'timeout' : 'cancelled')
  f.released()
})

it('keeps concurrent sessions independent when one is disposed', async () => {
  const first = fixture()
  const second = fixture()
  const [a, b] = await Promise.all([first.start(), second.start()])
  expect(a.id).not.toBe(b.id)
  await a.dispose()
  expect((await a.result).stopReason).toBe('aborted')
  second.send(chunk('other'))
  second.send(end)
  second.close(true)
  expect(await b.result).toEqual({ stopReason: 'completed', output: [{ type: 'text', text: 'other' }] })
  first.released()
  second.released()
})
