import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { keychainToken } from '../src/oauth.ts'
import { sandboxExec, seatbeltArgs } from '../src/seatbelt.ts'
import { classifyLogin, diagnose } from './seatbelt-live.ts'

const paths = vi.hoisted(() => ({ root: '', temp: '' }))
vi.mock('node:child_process', () => ({ execFile: vi.fn(), spawn: vi.fn() }))
vi.mock('node:os', () => ({ userInfo: () => ({ homedir: paths.root }) }))
vi.mock('node:fs', async original => {
  const fs = await original<typeof import('node:fs')>()
  return {
    ...fs,
    mkdtempSync: (prefix: string) => prefix === '/private/tmp/fishpond-agy-'
      ? paths.temp = fs.mkdtempSync(join(paths.root, 'private-')) : fs.mkdtempSync(prefix),
  }
})
vi.mock('node:net', () => ({
  createServer: () => Object.assign(new EventEmitter(), {
    listen(this: EventEmitter) { queueMicrotask(() => this.emit('listening')) }, close() {},
  }),
}))
vi.mock('../src/seatbelt.ts', async original => ({
  ...await original<typeof import('../src/seatbelt.ts')>(), probeSeatbelt: async () => '1.6.7',
}))

const signal = new AbortController().signal
const secret = 'synthetic-only'
const json = JSON.stringify({ fixture: secret, nested: { value: '测试' } })
const provider = vi.fn(keychainToken)
let binary: string

beforeEach(() => {
  vi.stubGlobal('process', Object.create(process, { platform: { value: 'darwin' }, kill: { value: vi.fn() } }))
  paths.root = mkdtempSync(join(process.cwd(), 'node_modules', 'test-live-'))
  paths.temp = ''
  mkdirSync(join(paths.root, '.local/bin'), { recursive: true })
  binary = join(paths.root, '.local/bin/agy')
  writeFileSync(binary, 'fixture', { mode: 0o700 })
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.clearAllMocks()
  rmSync(paths.root, { recursive: true, force: true })
})

it.each([
  [0, 'Signed in as: fixture', 'signed-in'],
  [0, 'Signed in (fixture)', 'signed-in'],
  [0, 'Signed in.', 'signed-in'],
  [0, '', 'signed-in'],
  [0, 'unknown', 'signed-in'],
  [0, 'not signed in', 'not-signed-in'],
  [1, 'not signed in (unrecognized saved credential format)', 'unrecognized-format'],
  [1, 'failed to unmarshal token', 'parse-error'],
  [1, 'Signed in as fixture', 'startup-error'],
  [1, 'Error: not signed in (saved credentials are expired or revoked); run \'agy login\' to sign in', 'expired-or-revoked'],
  [1, 'Error: could not verify saved credentials: Post "https://oauth2.googleapis.com/token": dial tcp: lookup oauth2.googleapis.com: no such host', 'network-error'],
  [1, 'Error: could not verify saved credentials: tls: failed to verify certificate: SecPolicyCreateSSL error: 0', 'network-error'],
  [1, 'Error: could not verify saved credentials: invalid_grant', 'verify-failed'],
  [null, 'Signed in as fixture', 'startup-error'],
  [0, 'Signed in as fixture\nnot signed in', 'not-signed-in'],
] as const)('classifies login output %#', (code, output, expected) => {
  expect(classifyLogin(code, output)).toBe(expected)
})

it.each([[], ['--other'], ['--live', '--live']].map(args => ({ args })))('never looks up credentials for $args', async ({ args }) => {
  expect(await diagnose(args, signal, provider)).toMatchObject({
    stage: args.length ? 'arguments' : 'preflight-only', keychainAttempts: 0, cleaned: null,
  })
  expect(provider).not.toHaveBeenCalled()
  expect(execFile).not.toHaveBeenCalled()
  expect(spawn).not.toHaveBeenCalled()
})

function mockLogin(output: string, code: number) {
  const envelope = Buffer.from('go-keyring-base64:' + Buffer.from(json).toString('base64') + '\n')
  const stdout = Buffer.from(output)
  const stderr = Buffer.from(secret)
  const token = () => readFileSync(join(paths.temp, 'home/.gemini/antigravity-cli/antigravity-oauth-token'))
  let written: Buffer | undefined
  vi.mocked(execFile).mockImplementationOnce((...args) => {
    const finish = args.at(-1) as (error: null, stdout: Buffer) => void
    queueMicrotask(() => finish(null, envelope))
    return {} as ChildProcess
  }).mockImplementationOnce((...args) => {
    written = token()
    const finish = args.at(-1) as (error: Error | null, stdout: Buffer, stderr: Buffer) => void
    queueMicrotask(() => finish(code ? Object.assign(Error(secret), { code }) : null, stdout, stderr))
    return {} as ChildProcess
  })
  return () => {
    expect(provider).toHaveBeenCalledOnce()
    expect(execFile).toHaveBeenCalledTimes(2)
    expect(vi.mocked(execFile).mock.calls[0][0]).toBe('/usr/bin/security')
    const args = seatbeltArgs(binary, paths.temp)
    expect(execFile).toHaveBeenNthCalledWith(2, sandboxExec, [...args.slice(0, -1), 'login', '--status'],
      expect.objectContaining({ cwd: join(paths.temp, 'review'), env: {
        HOME: join(paths.temp, 'home'), TMPDIR: join(paths.temp, 'tmp'),
        ANTIGRAVITY_APP_DATA_DIR: join(paths.temp, 'data'), AGY_CLI_DISABLE_AUTO_UPDATE: '1',
        AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1',
      } }), expect.any(Function))
    expect(written?.equals(Buffer.from(json))).toBe(true)
    for (const buffer of [envelope, stdout, stderr]) expect(buffer.every(b => b === 0)).toBe(true)
    expect(existsSync(paths.temp)).toBe(false)
  }
}

it.each([
  ['not signed in', 0, 'not-signed-in'],
  ['not signed in (unrecognized saved credential format)', 1, 'unrecognized-format'],
  ['failed to unmarshal token', 1, 'parse-error'],
  ['unknown', 1, 'startup-error'],
] as const)('removes the private HOME without ACP on %s', async (output, code, loginStatus) => {
  const verify = mockLogin(output, code)
  const report = await diagnose(['--live'], signal, provider)
  expect(JSON.parse(JSON.stringify(report))).toEqual({ stage: 'login-status', loginStatus, keychainAttempts: 1, cleaned: true })
  expect(spawn).not.toHaveBeenCalled()
  verify()
})

it('cleans up if ACP fails to launch after successful login', async () => {
  const verify = mockLogin('Signed in', 0)
  vi.mocked(spawn).mockImplementationOnce(() => { throw Error(secret) })
  expect(await diagnose(['--live'], signal, provider)).toEqual({
    stage: 'cage', loginStatus: 'signed-in', keychainAttempts: 1, cleaned: true,
  })
  verify()
})

function mockAcp(error?: object) {
  const child = Object.assign(new EventEmitter(), { pid: 12345, stdin: new PassThrough(), stdout: new PassThrough() })
  const methods: string[] = []
  const send = (frame: object) => child.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n')
  child.stdin.on('data', data => {
    const { id, method } = JSON.parse(data)
    methods.push(method)
    queueMicrotask(() => {
      if (id === 1) return send({ id, result: { protocolVersion: 1, agentInfo: { name: 'Antigravity ACP Server' } } })
      if (id === 2 && error) {
        send({ id, error: { ...error, data: secret } })
        return child.emit('close', 1)
      }
      if (id === 2) return send({ id, result: { sessionId: 's', models: { currentModelId: 'gemini-3.5-flash' } } })
      const update = { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OK' } }
      send({ method: 'session/update', params: { sessionId: 's', update } })
      send({ id, result: { stopReason: 'end_turn' } })
      child.emit('close', 0)
    })
  })
  vi.mocked(spawn).mockReturnValueOnce(child as unknown as ChildProcess)
  return methods
}

it('accepts a short empty ACP reply only after successful login', async () => {
  const verify = mockLogin('Signed in as ' + secret, 0)
  const methods = mockAcp()
  expect(await diagnose(['--live'], signal, provider)).toEqual({
    stage: 'completed', loginStatus: 'signed-in', keychainAttempts: 1, cleaned: true,
  })
  expect(methods).toEqual(['initialize', 'session/new', 'session/prompt'])
  verify()
})

it.each([
  [{ code: -32000, message: 'Authentication required' }, { rpcCode: -32000, rpcMessage: 'Authentication required' }],
  [{ code: -32603, message: 'Authentication required ' + secret }, { rpcCode: -32603 }],
  [{ code: secret, message: secret }, {}],
] as const)('reuses HOME for ACP and reports only safe session RPC details %#', async (error, details) => {
  const verify = mockLogin('Signed in as: ' + secret, 0)
  const methods = mockAcp(error)
  const report = await diagnose(['--live'], signal, provider)
  expect(JSON.parse(JSON.stringify(report))).toEqual({
    stage: 'session/rpc', loginStatus: 'signed-in', keychainAttempts: 1, cleaned: true, ...details,
  })
  expect(methods).toEqual(['initialize', 'session/new'])
  expect(spawn).toHaveBeenCalledExactlyOnceWith(sandboxExec, seatbeltArgs(binary, paths.temp), expect.objectContaining({
    cwd: join(paths.temp, 'review'), env: vi.mocked(execFile).mock.calls[1][2]?.env,
  }))
  verify()
})
