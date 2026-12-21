import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import {
  chmodSync, closeSync, existsSync, fstatSync, linkSync, mkdirSync, mkdtempSync,
  readdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cageArgs, openAgy, spawnCagedAgy } from '../src/cage.ts'
import { privateHome } from '../src/oauth.ts'

const paths = vi.hoisted(() => ({ root: '', available: true }))
vi.mock('node:child_process', () => ({ execFile: vi.fn(), spawn: vi.fn() }))
vi.mock('node:os', () => ({ userInfo: () => ({ homedir: paths.root }) }))
vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>()
  return {
    ...fs,
    lstatSync: (path: string) => path === '/usr/bin/bwrap' ? { isFile: () => paths.available } : fs.lstatSync(path),
    accessSync: (path: string, mode: number) => {
      if (path !== '/usr/bin/bwrap') fs.accessSync(path, mode)
    },
    mkdtempSync: (prefix: string) => fs.mkdtempSync(prefix === '/tmp/fleet-agy-home-'
      ? join(paths.root, 'fake-home-') : prefix),
  }
})

const signal = new AbortController().signal
let binary: string

beforeEach(() => {
  paths.available = true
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
  const dir = readlinkSync('/proc/self/fd/' + home.fd)
  try {
    expect(bytes.every(b => b === 0)).toBe(true)
    expect(fstatSync(home.fd).mode & 0o777).toBe(0o700)
    expect(readdirSync(dir)).toEqual(['.gemini'])
    const file = join(dir, '.gemini/antigravity-cli/antigravity-oauth-token')
    expect(statSync(file).mode & 0o777).toBe(0o600)
    expect(readFileSync(file, 'utf8')).toBe('fixture')
  } finally {
    closeSync(home.fd)
    home.cleanup()
  }
  expect(existsSync(dir)).toBe(false)
})

it('refuses missing, oversized and blank tokens before spawn', async () => {
  for (const bytes of [Buffer.alloc(0), Buffer.alloc(65537, 65), Buffer.from(' \n')]) {
    await expect(spawnCagedAgy(signal, () => bytes)).rejects.toThrow()
    expect(bytes.every(b => b === 0)).toBe(true)
  }
  expect(readdirSync(paths.root)).toEqual(['.local'])
  expect(spawn).not.toHaveBeenCalled()
})

it('checks bwrap and pinned executable before accessing OAuth', async () => {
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

it('binds only pinned files and runtime libraries, drops the host environment and cleans up on close', async () => {
  const filter = new PassThrough()
  const child = Object.assign(new EventEmitter(), {
    pid: 12345, stdin: new PassThrough(), stdout: new PassThrough(), stdio: [null, null, null, filter],
  })
  const kill = vi.spyOn(process, 'kill').mockReturnValue(true)
  vi.mocked(spawn).mockReturnValueOnce(child as unknown as ChildProcess)
  const transport = await spawnCagedAgy(signal, () => Buffer.from('fixture'))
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

it('rolls back the private HOME and both descriptors when spawn throws', async () => {
  vi.mocked(spawn).mockImplementationOnce(() => { throw Error('fixture') })
  await expect(spawnCagedAgy(signal, () => Buffer.from('fixture'))).rejects.toThrow('fixture')
  const options = vi.mocked(spawn).mock.calls[0][2]!
  for (const fd of (options.stdio as number[]).slice(4)) expect(() => fstatSync(fd)).toThrow()
  expect(readdirSync(paths.root)).toEqual(['.local'])
})

it('waits for close after an asynchronous spawn failure without stdio', async () => {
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

it('does not spawn if the request is cancelled while retrieving OAuth', async () => {
  const controller = new AbortController()
  const bytes = Buffer.from('fixture')
  const pending = spawnCagedAgy(controller.signal, async () => bytes)
  controller.abort()
  await expect(pending).rejects.toThrow()
  expect(bytes.every(b => b === 0)).toBe(true)
  expect(spawn).not.toHaveBeenCalled()
  expect(readdirSync(paths.root)).toEqual(['.local'])
})
