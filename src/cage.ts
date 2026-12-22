import { spawn } from 'node:child_process'
import {
  accessSync, closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readlinkSync, realpathSync,
} from 'node:fs'
import { userInfo } from 'node:os'
import { isAbsolute, join } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import { privateHome, type TokenProvider } from './oauth.ts'

export interface AcpTransport {
  input: Writable
  output: Readable
  /** Resolves after close and HOME removal. Only a clean exit returns true. */
  closed: Promise<boolean>
  kill(): void
}

const bwrap = '/usr/bin/bwrap'
export const cageCwd = '/tmp/review'
export const cageEnv = {
  HOME: '/tmp/home', TMPDIR: '/tmp', XDG_RUNTIME_DIR: '/tmp', ANTIGRAVITY_APP_DATA_DIR: '/tmp/data',
  DBUS_SESSION_BUS_ADDRESS: 'unix:path=/tmp/no-bus', AGY_CLI_DISABLE_AUTO_UPDATE: '1',
}

export function openAgy(path: string) {
  if (realpathSync(path) !== path) throw Error('Unsafe binary path')
  accessSync(path, constants.R_OK | constants.X_OK)
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.nlink !== 1 ||
        stat.size === 0 || (stat.mode & 0o7122) !== 0o100) throw Error('Unsafe binary')
    return fd
  } catch (error) {
    closeSync(fd)
    throw error
  }
}

// Never cover the cage runtime or expose a parent of the private HOME.
const reserved = ['/proc', '/sys', '/dev', '/run', '/bin', '/lib', '/lib64', '/etc', '/agy', '/tmp/home', '/tmp/data']

export function checkWorkspace(cwd: string) {
  const home = realpathSync.native(userInfo().homedir)
  const protectedPaths = [...reserved, join(home, '.local/share/keyrings'), join(home, '.local/bin/agy')]
  if (!isAbsolute(cwd) || cwd === '/' || cwd === home || home.startsWith(cwd + '/') || cwd.startsWith('/tmp/fishpond-agy-home-') ||
      cwd.split('/').includes('.git') || protectedPaths.some(path =>
        cwd === path || cwd.startsWith(path + '/') || path.startsWith(cwd + '/')) ||
      realpathSync.native(cwd) !== cwd || !lstatSync(cwd).isDirectory()) throw Error('Unsafe workspace')

  // Recursive binds include submounts. Inspect the mount table, not repository contents.
  for (const line of readFileSync('/proc/self/mountinfo', 'utf8').trim().split('\n')) {
    const path = line.split(' ', 5)[4].replace(/\\([0-7]{3})/g, (_, octal) => String.fromCharCode(parseInt(octal, 8)))
    if (path.startsWith(cwd + '/')) throw Error('Nested mount')
  }
}

function pinWorkspace(cwd: string, files: number[]) {
  // Recheck after the asynchronous OAuth lookup. Open .git relative to the
  // pinned directory so a renamed ancestor cannot redirect the second bind.
  checkWorkspace(cwd)
  const root = openSync(cwd, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  files.push(root)
  const pinned = '/proc/self/fd/' + root
  if (readlinkSync(pinned) !== cwd) throw Error('Workspace changed')
  const git = join(pinned, '.git')
  const entry = lstatSync(git, { throwIfNoEntry: false })
  if (!entry) return false
  if (!entry.isFile() && !entry.isDirectory()) throw Error('Unsafe git metadata')
  const fd = openSync(git, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  files.push(fd)
  const stat = fstatSync(fd)
  if (stat.dev !== entry.dev || stat.ino !== entry.ino || (stat.isFile() && stat.nlink !== 1) ||
      readlinkSync('/proc/self/fd/' + fd) !== join(cwd, '.git')) throw Error('Unsafe git metadata')
  return true
}

export function cageArgs(workspace?: string, hasGit = false) {
  const libs = ['libresolv.so.2', 'libpthread.so.0', 'libm.so.6', 'libdl.so.2', 'librt.so.1', 'libc.so.6']
  const runtime = ['/lib64/ld-linux-x86-64.so.2', ...libs.map(name => '/lib/x86_64-linux-gnu/' + name),
    '/etc/resolv.conf', '/etc/ssl/certs/ca-certificates.crt']
  return ['--die-with-parent', '--new-session', '--unshare-all', '--share-net', '--cap-drop', 'ALL',
    '--proc', '/proc', '--dev', '/dev', '--perms', '0700', '--tmpfs', '/tmp',
    ...['/tmp/home', '/tmp/home/.gemini', '/tmp/data', workspace ?? cageCwd].flatMap(dir => ['--perms', '0700', '--dir', dir]),
    ...runtime.flatMap(path => ['--ro-bind', path, path]),
    '--ro-bind-fd', '4', '/agy', '--bind-fd', '5', '/tmp/home',
    ...(workspace ? ['--ro-bind', '/bin/sh', '/bin/sh', '--bind-fd', '6', workspace] : []),
    ...(workspace && hasGit ? ['--ro-bind-fd', '7', join(workspace, '.git')] : []),
    '--remount-ro', '/', '--seccomp', '3', '--chdir', workspace ?? cageCwd, '--', '/agy', 'acp']
}

// Sharing the network namespace also shares abstract Unix sockets. Restrict
// socket(2) to IPv4/IPv6, reject compat ABIs and alternate io_uring creation.
function socketFilter() {
  // Linux x86_64 classic BPF: opcode, true jump, false jump, operand.
  const rules = [
    [0x20, 0, 0, 4], // seccomp_data.arch
    [0x15, 0, 7, 0xc000003e], // AUDIT_ARCH_X86_64
    [0x20, 0, 0, 0], // syscall number
    [0x35, 5, 0, 0x40000000], // x32
    [0x15, 4, 0, 425], // io_uring_setup
    [0x15, 0, 4, 41], // socket
    [0x20, 0, 0, 16], // args[0]
    [0x15, 2, 0, 2], // AF_INET
    [0x15, 1, 0, 10], // AF_INET6
    [0x06, 0, 0, 0x00050001], // EPERM
    [0x06, 0, 0, 0x7fff0000], // ALLOW
  ]
  const filter = Buffer.alloc(rules.length * 8)
  rules.forEach(([op, yes, no, value], i) => {
    filter.writeUInt16LE(op, i * 8)
    filter[i * 8 + 2] = yes
    filter[i * 8 + 3] = no
    filter.writeUInt32LE(value, i * 8 + 4)
  })
  return filter
}

async function launch(files: number[], home: Awaited<ReturnType<typeof privateHome>>, workspace?: string): Promise<AcpTransport> {
  const hasGit = workspace !== undefined && pinWorkspace(workspace, files)
  const child = spawn(bwrap, cageArgs(workspace, hasGit), {
    cwd: '/', detached: true, env: workspace ? { ...cageEnv, PATH: '/bin' } : cageEnv,
    stdio: ['pipe', 'pipe', 'ignore', 'pipe', ...files],
  })
  // On asynchronous spawn failure Node may return no stdio handles.
  // Observe its error and close before rolling back the pinned HOME.
  if (child.pid === undefined) {
    await new Promise<void>(resolve => {
      child.once('error', () => {})
      child.once('close', () => resolve())
    })
    throw Error('Cage unavailable')
  }
  let failed = false
  let killed = false
  function kill() {
    if (killed || !child.pid) return
    killed = true
    try {
      process.kill(-child.pid, 'SIGKILL')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
        failed = true
        child.kill('SIGKILL')
      }
    }
  }

  const filter = child.stdio[3] as Writable
  const fail = () => {
    failed = true
    kill()
  }
  const closed = new Promise<boolean>(resolve => {
    child.once('exit', kill)
    child.on('error', fail)
    filter.on('error', fail)
    child.once('close', code => {
      child.off('exit', kill)
      child.off('error', fail)
      filter.off('error', fail)
      try { home.cleanup() } catch { failed = true }
      resolve(code === 0 && !failed)
    })
  })
  try { filter.end(socketFilter()) } catch { fail() }
  return { input: child.stdin!, output: child.stdout!, closed, kill }
}

export async function spawnCagedAgy(signal: AbortSignal, provider?: TokenProvider, workspace?: string): Promise<AcpTransport> {
  if (process.platform !== 'linux' || process.arch !== 'x64' || !lstatSync(bwrap).isFile()) {
    throw Error('Cage unavailable')
  }
  accessSync(bwrap, constants.X_OK)
  const files = [openAgy(join(userInfo().homedir, '.local/bin/agy'))]
  let home: Awaited<ReturnType<typeof privateHome>> | undefined
  try {
    let pending: Promise<AcpTransport>
    try {
      home = await privateHome(signal, provider)
      files.push(home.fd)
      signal.throwIfAborted()
      pending = launch(files, home, workspace)
    } finally {
      // spawn duplicates the descriptors synchronously, even if it later emits error.
      for (const fd of files) closeSync(fd)
    }
    return await pending
  } catch (error) {
    home?.cleanup()
    throw error
  }
}
