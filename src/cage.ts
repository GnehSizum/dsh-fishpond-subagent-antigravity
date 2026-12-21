import { spawn } from 'node:child_process'
import { accessSync, closeSync, constants, fstatSync, lstatSync, openSync, realpathSync } from 'node:fs'
import { userInfo } from 'node:os'
import { join } from 'node:path'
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

export function cageArgs() {
  const libs = ['libresolv.so.2', 'libpthread.so.0', 'libm.so.6', 'libdl.so.2', 'librt.so.1', 'libc.so.6']
  const runtime = ['/lib64/ld-linux-x86-64.so.2', ...libs.map(name => '/lib/x86_64-linux-gnu/' + name),
    '/etc/resolv.conf', '/etc/ssl/certs/ca-certificates.crt']
  return ['--die-with-parent', '--new-session', '--unshare-all', '--share-net', '--cap-drop', 'ALL',
    '--proc', '/proc', '--dev', '/dev', '--perms', '0700', '--tmpfs', '/tmp',
    ...['/tmp/home', '/tmp/home/.gemini', '/tmp/data', cageCwd].flatMap(dir => ['--perms', '0700', '--dir', dir]),
    ...runtime.flatMap(path => ['--ro-bind', path, path]),
    '--ro-bind-fd', '4', '/agy', '--bind-fd', '5', '/tmp/home',
    '--remount-ro', '/', '--seccomp', '3', '--chdir', cageCwd, '--', '/agy', 'acp']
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

async function launch(binary: number, home: Awaited<ReturnType<typeof privateHome>>): Promise<AcpTransport> {
  const child = spawn(bwrap, cageArgs(), {
    cwd: '/', detached: true, env: cageEnv,
    stdio: ['pipe', 'pipe', 'ignore', 'pipe', binary, home.fd],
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

export async function spawnCagedAgy(signal: AbortSignal, provider?: TokenProvider): Promise<AcpTransport> {
  if (process.platform !== 'linux' || process.arch !== 'x64' || !lstatSync(bwrap).isFile()) {
    throw Error('Cage unavailable')
  }
  accessSync(bwrap, constants.X_OK)
  const binary = openAgy(join(userInfo().homedir, '.local/bin/agy'))
  try {
    const home = await privateHome(signal, provider)
    try {
      signal.throwIfAborted()
      return await launch(binary, home)
    } catch (error) {
      home.cleanup()
      throw error
    } finally {
      closeSync(home.fd)
    }
  } finally {
    closeSync(binary)
  }
}
