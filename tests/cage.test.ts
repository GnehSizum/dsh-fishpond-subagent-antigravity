import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import {
  chmodSync, closeSync, existsSync, fstatSync, linkSync, mkdirSync, mkdtempSync,
  readdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cageArgs, cageEnv, checkWorkspace, openAgy, spawnCagedAgy } from '../src/cage.ts'
import { keychainToken, privateHome } from '../src/oauth.ts'

const paths = vi.hoisted(() => ({ root: '', available: true, mounts: '' }))
vi.mock('node:child_process', () => ({ execFile: vi.fn(), spawn: vi.fn() }))
vi.mock('node:os', () => ({ userInfo: () => ({ homedir: paths.root }) }))
vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>()
  return {
    ...fs,
    lstatSync: (path: string, options?: { throwIfNoEntry: boolean }) =>
      path === '/usr/bin/bwrap' ? { isFile: () => paths.available } : fs.lstatSync(path, options),
    readFileSync: (path: string, encoding: BufferEncoding) =>
      path === '/proc/self/mountinfo' && paths.mounts ? paths.mounts : fs.readFileSync(path, encoding),
    accessSync: (path: string, mode: number) => {
      if (path !== '/usr/bin/bwrap') fs.accessSync(path, mode)
    },
    mkdtempSync: (prefix: string) => fs.mkdtempSync(prefix === '/tmp/fishpond-agy-home-' || prefix === '/private/tmp/fishpond-agy-'
      ? join(paths.root, 'fake-home-') : prefix),
  }
})

const bwrapTest = it.skipIf(process.platform !== 'linux' || process.arch !== 'x64')
const signal = new AbortController().signal
let binary: string

beforeEach(() => {
  paths.available = true
  paths.mounts = ''
  paths.root = mkdtempSync(join(process.cwd(), 'node_modules', 'test-agy-'))
  mkdirSync(join(paths.root, '.local/bin'), { recursive: true })
  binary = join(paths.root, '.local/bin/agy')
  writeFileSync(binary, 'fixture', { mode: 0o700 })
})

afterEach(() => {
  rmSync(paths.root, { recursive: true, force: true })
  vi.restoreAllMocks()
  expect(execFile).not.toHaveBeenCalled()
  vi.clearAllMocks()
})

it('copies only a fake token into a fresh private HOME and erases the input', async () => {
  const bytes = Buffer.from('fixture\n')
  const home = await privateHome(signal, () => bytes)
  const dir = process.platform === 'linux' ? readlinkSync('/proc/self/fd/' + home.fd) : home.home
  try {
    expect(bytes.every(b => b === 0)).toBe(true)
    expect(fstatSync(home.fd).mode & 0o777).toBe(0o700)
    expect(readdirSync(dir)).toEqual(['.gemini'])
    const file = join(dir, '.gemini/antigravity-cli/antigravity-oauth-token')
    expect(statSync(file).mode & 0o777).toBe(0o600)
    expect(readFileSync(file).equals(Buffer.from('fixture'))).toBe(true)
  } finally {
    closeSync(home.fd)
    home.cleanup()
  }
  expect(existsSync(dir)).toBe(false)
})

it('refuses missing, oversized and blank tokens before spawn', async () => {
  for (const bytes of [Buffer.alloc(0), Buffer.alloc(65537, 65), Buffer.from(' \n')]) {
    const start = process.platform === 'linux' ? spawnCagedAgy : privateHome
    await expect(start(signal, () => bytes)).rejects.toThrow()
    expect(bytes.every(b => b === 0)).toBe(true)
  }
  expect(readdirSync(paths.root)).toEqual(['.local'])
  expect(spawn).not.toHaveBeenCalled()
})

it('clears the provider buffer on cancellation before creating a HOME', async () => {
  const controller = new AbortController()
  const bytes = Buffer.from('fixture')
  const pending = privateHome(controller.signal, async () => bytes)
  controller.abort()
  await expect(pending).rejects.toThrow()
  expect(bytes.every(b => b === 0)).toBe(true)
  expect(readdirSync(paths.root)).toEqual(['.local'])
})

it.skipIf(process.platform !== 'darwin')('reports denied sandbox_apply before OAuth without forwarding stderr', async () => {
  const provider = vi.fn(() => Buffer.from('fixture'))
  const pending = spawnCagedAgy(signal, provider, undefined, 'seatbelt')
  const [command, args, , callback] = vi.mocked(execFile).mock.calls[0]
  expect(command).toBe('/usr/bin/sandbox-exec')
  expect(args?.at(-1)).toBe('/usr/bin/true')
  vi.mocked(execFile).mockClear()
  const finish = callback as unknown as (error: Error) => void
  finish(Object.assign(Error('private'), { stderr: 'sandbox-exec: sandbox_apply: Operation not permitted\nprivate' }))
  await expect(pending).rejects.toThrow(/^Seatbelt unavailable: current environment denied sandbox_apply$/)
  expect(provider).not.toHaveBeenCalled()
  expect(spawn).not.toHaveBeenCalled()
  expect(readdirSync(paths.root)).toEqual(['.local'])
})

it.skipIf(process.platform !== 'darwin').each(['encoded', 'plain', 'failure', 'invalid'])(
  'handles a mocked host Keychain response (%s) and clears it', async kind => {
    const bytes = kind === 'encoded' ? Buffer.from('go-keyring-base64:' + Buffer.from('fixture').toString('base64') + '\n')
      : kind === 'invalid' ? Buffer.from('go-keyring-base64:!') : Buffer.from('fixture\n')
    const pending = privateHome(signal, keychainToken)
    const [command, args, options, callback] = vi.mocked(execFile).mock.calls[0]
    expect(command).toBe('/usr/bin/security')
    expect(args).toEqual(['find-generic-password', '-s', 'gemini', '-a', 'antigravity-unified', '-w'])
    expect(options).toMatchObject({ cwd: '/', env: {}, encoding: 'buffer' })
    vi.mocked(execFile).mockClear()
    const finish = callback as unknown as (error: Error | null, stdout: Buffer) => void
    finish(kind === 'failure' ? Error('private') : null, bytes)
    if (kind === 'failure' || kind === 'invalid') {
      await expect(pending).rejects.toThrow(/^(OAuth unavailable|Invalid OAuth)$/)
    } else {
      const home = await pending
      try {
        const file = join(home.home, '.gemini/antigravity-cli/antigravity-oauth-token')
        expect(readFileSync(file).equals(Buffer.from('fixture'))).toBe(true)
      } finally {
        closeSync(home.fd)
        home.cleanup()
      }
    }
    expect(bytes.every(b => b === 0)).toBe(true)
    expect(readdirSync(paths.root)).toEqual(['.local'])
  },
)

bwrapTest('checks bwrap and pinned executable before accessing OAuth', async () => {
  const provider = vi.fn(() => Buffer.from('fixture'))
  paths.available = false
  await expect(spawnCagedAgy(signal, provider)).rejects.toThrow()
  paths.available = true
  for (const mode of [0o600, 0o777, 0o720, 0o4700]) {
    chmodSync(binary, mode)
    await expect(spawnCagedAgy(signal, provider)).rejects.toThrow()
  }
  chmodSync(binary, 0o700)
  const alias = join(paths.root, 'link')
  symlinkSync(binary, alias)
  expect(() => openAgy(alias)).toThrow()
  linkSync(binary, join(paths.root, 'hardlink'))
  await expect(spawnCagedAgy(signal, provider)).rejects.toThrow()
  expect(provider).not.toHaveBeenCalled()
  expect(spawn).not.toHaveBeenCalled()
})

bwrapTest('binds only pinned files and runtime libraries, drops the host environment and cleans up on close', async () => {
  const filter = new PassThrough()
  const child = Object.assign(new EventEmitter(), {
    pid: 12345, stdin: new PassThrough(), stdout: new PassThrough(), stdio: [null, null, null, filter],
  })
  const kill = vi.spyOn(process, 'kill').mockReturnValue(true)
  vi.mocked(spawn).mockReturnValueOnce(child as unknown as ChildProcess)
  const transport = await spawnCagedAgy(signal, () => Buffer.from('fixture'))
  expect(transport).toMatchObject({ backend: 'bwrap', cwd: '/tmp/review' })
  const args = cageArgs()
  expect(spawn).toHaveBeenCalledWith('/usr/bin/bwrap', args, {
    cwd: '/', detached: true,
    stdio: ['pipe', 'pipe', 'ignore', 'pipe', expect.any(Number), expect.any(Number)],
    env: {
      HOME: '/tmp/home', TMPDIR: '/tmp', XDG_RUNTIME_DIR: '/tmp', ANTIGRAVITY_APP_DATA_DIR: '/tmp/data',
      DBUS_SESSION_BUS_ADDRESS: 'unix:path=/tmp/no-bus', AGY_CLI_DISABLE_AUTO_UPDATE: '1',
    },
  })
  const options = vi.mocked(spawn).mock.calls[0][2]!
  for (const fd of (options.stdio as number[]).slice(4)) expect(() => fstatSync(fd)).toThrow()
  expect(args.join(' ')).toContain('--unshare-all --share-net --cap-drop ALL')
  expect(args.join(' ')).toContain('--tmpfs /tmp')
  expect(args.slice(args.indexOf('--ro-bind-fd'))).toEqual([
    '--ro-bind-fd', '4', '/agy', '--bind-fd', '5', '/tmp/home', '--remount-ro', '/', '--seccomp', '3',
    '--chdir', '/tmp/review', '--', '/agy', 'acp',
  ])
  const runtime = [
    '/lib64/ld-linux-x86-64.so.2',
    ...['libresolv.so.2', 'libpthread.so.0', 'libm.so.6', 'libdl.so.2', 'librt.so.1', 'libc.so.6']
      .map(lib => '/lib/x86_64-linux-gnu/' + lib),
    '/etc/resolv.conf', '/etc/ssl/certs/ca-certificates.crt',
  ]
  expect(args.slice(args.indexOf('--ro-bind'), args.indexOf('--ro-bind-fd')))
    .toEqual(runtime.flatMap(path => ['--ro-bind', path, path]))
  expect(new Set(args.filter(arg => arg.startsWith('/')))).toEqual(new Set([
    ...runtime, '/', '/proc', '/dev', '/agy', '/tmp', '/tmp/home', '/tmp/home/.gemini', '/tmp/data', '/tmp/review',
  ]))
  expect(filter.read().length).toBe(11 * 8)
  expect(readdirSync(paths.root)).toHaveLength(2)
  transport.kill()
  child.emit('exit', null)
  expect(kill).toHaveBeenCalledExactlyOnceWith(-12345, 'SIGKILL')
  expect(readdirSync(paths.root)).toHaveLength(2)
  child.emit('close', null)
  expect(await transport.closed).toBe(false)
  expect(readdirSync(paths.root)).toEqual(['.local'])
})

bwrapTest('rolls back the private HOME and both descriptors when spawn throws', async () => {
  vi.mocked(spawn).mockImplementationOnce(() => { throw Error('fixture') })
  await expect(spawnCagedAgy(signal, () => Buffer.from('fixture'))).rejects.toThrow('fixture')
  const options = vi.mocked(spawn).mock.calls[0][2]!
  for (const fd of (options.stdio as number[]).slice(4)) expect(() => fstatSync(fd)).toThrow()
  expect(readdirSync(paths.root)).toEqual(['.local'])
})

bwrapTest('waits for close after an asynchronous spawn failure without stdio', async () => {
  const child = new EventEmitter()
  vi.mocked(spawn).mockReturnValueOnce(child as ChildProcess)
  const pending = spawnCagedAgy(signal, () => Buffer.from('fixture'))
  await new Promise(resolve => setImmediate(resolve))
  child.emit('error', Error('fixture'))
  expect(readdirSync(paths.root)).toHaveLength(2)
  child.emit('close', -1)
  await expect(pending).rejects.toThrow('Cage unavailable')
  expect(readdirSync(paths.root)).toEqual(['.local'])
})

bwrapTest('does not spawn if the request is cancelled while retrieving OAuth', async () => {
  const controller = new AbortController()
  const bytes = Buffer.from('fixture')
  const pending = spawnCagedAgy(controller.signal, async () => bytes)
  controller.abort()
  await expect(pending).rejects.toThrow()
  expect(bytes.every(b => b === 0)).toBe(true)
  expect(spawn).not.toHaveBeenCalled()
  expect(readdirSync(paths.root)).toEqual(['.local'])
})

bwrapTest('requires canonical directories and rejects home, runtime conflicts and escaped nested mount points', () => {
  const cwd = join(paths.root, 'repo space')
  mkdirSync(cwd)
  symlinkSync(cwd, join(paths.root, 'alias'))
  for (const path of ['/', paths.root, '/tmp', '/proc', '.', join(paths.root, '.local'), binary, cwd + '/.', join(paths.root, 'alias')]) {
    expect(() => checkWorkspace(path)).toThrow()
  }
  const escaped = cwd.replace(' ', '\\040')
  paths.mounts = '1 2 0:3 / ' + escaped + '-other/data rw - tmpfs none rw'
  expect(() => checkWorkspace(cwd)).not.toThrow()
  paths.mounts += '\n3 4 0:5 / ' + escaped + '/nested rw - tmpfs none rw'
  expect(() => checkWorkspace(cwd)).toThrow('Nested mount')
})

bwrapTest.each(['file', 'directory', 'absent'])('pins the workspace with .git %s and closes all inherited fds', async kind => {
  const cwd = join(paths.root, 'repo')
  mkdirSync(cwd)
  const git = join(cwd, '.git')
  if (kind === 'file') writeFileSync(git, 'fixture')
  if (kind === 'directory') mkdirSync(git)
  const child = Object.assign(new EventEmitter(), {
    pid: 12345, stdin: new PassThrough(), stdout: new PassThrough(), stdio: [null, null, null, new PassThrough()],
  })
  let home = ''
  const expected = kind === 'absent' ? [cwd] : [cwd, git]
  vi.mocked(spawn).mockImplementationOnce((_command, _args, options) => {
    const files = options!.stdio as number[]
    home = readlinkSync('/proc/self/fd/' + files[5])
    expect(files.slice(6).map(fd => readlinkSync('/proc/self/fd/' + fd))).toEqual(expected)
    return child as unknown as ChildProcess
  })
  const transport = await spawnCagedAgy(signal, () => Buffer.from('fixture'), cwd)
  const [, args, options] = vi.mocked(spawn).mock.calls[0]
  expect(options!.env).toEqual({ ...cageEnv, PATH: '/bin' })
  expect(args!.slice(args!.indexOf('--ro-bind-fd'))).toEqual([
    '--ro-bind-fd', '4', '/agy', '--bind-fd', '5', '/tmp/home',
    '--ro-bind', '/bin/sh', '/bin/sh', '--bind-fd', '6', cwd,
    ...(kind === 'absent' ? [] : ['--ro-bind-fd', '7', git]),
    '--remount-ro', '/', '--seccomp', '3', '--chdir', cwd, '--', '/agy', 'acp',
  ])
  for (const fd of (options!.stdio as number[]).slice(4)) expect(() => fstatSync(fd)).toThrow()
  expect(existsSync(home)).toBe(true)
  child.emit('close', 0)
  expect(await transport.closed).toBe(true)
  expect(existsSync(home)).toBe(false)
})

bwrapTest('refuses a redirected .git and rolls back HOME without spawning', async () => {
  const cwd = join(paths.root, 'repo')
  mkdirSync(cwd)
  symlinkSync('/tmp', join(cwd, '.git'))
  await expect(spawnCagedAgy(signal, () => Buffer.from('fixture'), cwd)).rejects.toThrow('Unsafe git metadata')
  expect(spawn).not.toHaveBeenCalled()
  expect(readdirSync(paths.root)).toEqual(['.local', 'repo'])
})

bwrapTest('rolls back every workspace descriptor and HOME on launch failure', async () => {
  const cwd = join(paths.root, 'repo')
  mkdirSync(join(cwd, '.git'), { recursive: true })
  vi.mocked(spawn).mockImplementationOnce(() => { throw Error('fixture') })
  await expect(spawnCagedAgy(signal, () => Buffer.from('fixture'), cwd)).rejects.toThrow('fixture')
  const fds = (vi.mocked(spawn).mock.calls[0][2]!.stdio as number[]).slice(4)
  expect(fds).toHaveLength(4)
  for (const fd of fds) expect(() => fstatSync(fd)).toThrow()
  expect(readdirSync(paths.root)).toEqual(['.local', 'repo'])
})
