import { execFile } from 'node:child_process'
import { accessSync, constants, lstatSync, readFileSync, realpathSync } from 'node:fs'
import { userInfo } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { promisify } from 'node:util'

export const sandboxExec = '/usr/bin/sandbox-exec'
const execute = promisify(execFile)

// Keep paths out of SBPL source, including arbitrary workspace names.
const base = `(version 1)
(deny default file-test-existence mach-lookup)
(import "dyld-support.sb")
(allow process-exec (literal (param "BIN")))
(allow file-read* file-test-existence file-map-executable (literal (param "BIN"))
  (subpath "/usr/lib" "/System/Library/Frameworks" "/System/Library/PrivateFrameworks" "/System/Library/dyld"))
(allow sysctl-read
  (sysctl-name-prefix "hw." "kern.os" "machdep.cpu." "net.routetable.")
  (sysctl-name "kern.argmax" "kern.version" "kern.usrstack64" "kern.maxfilesperproc"))
(allow file-read* file-test-existence (literal "/dev/null" "/dev/random" "/dev/urandom"))
(allow file-write-data (literal "/dev/null"))`

export async function probeSeatbelt(signal: AbortSignal, binary: string) {
  const stat = lstatSync(sandboxExec)
  if (!stat.isFile() || stat.uid !== 0 || (stat.mode & 0o022)) throw Error('Unsafe sandbox-exec')
  accessSync(sandboxExec, constants.X_OK)
  const options = { signal, timeout: 5000, killSignal: 'SIGKILL', maxBuffer: 4096,
    cwd: '/', env: { AGY_CLI_DISABLE_AUTO_UPDATE: '1' } } as const
  await execute(sandboxExec, ['-D', 'BIN=/usr/bin/true', '-p', base, '/usr/bin/true'], options)
  const { stdout } = await execute(sandboxExec, ['-D', 'BIN=' + binary, '-p', base, binary, '--version'], options)
  const version = stdout.match(/\bv?(\d+\.\d+\.\d+)\b/)?.[1]
  if (!version) throw Error('Unknown agy version')
  return version
}

function pointer(path: string) {
  const stat = lstatSync(path)
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 4096 || realpathSync.native(path) !== path) {
    throw Error('Unsafe git pointer')
  }
  return readFileSync(path, 'utf8').trimEnd()
}

export function seatbeltWorkspace(cwd: string) {
  const home = realpathSync.native(userInfo().homedir)
  const path = cwd.toLowerCase()
  const reserved = ['/system', '/library', '/usr', '/bin', '/sbin', '/dev', '/private/etc', '/private/var',
    ...['Library', '.local/bin', '.ssh', '.gemini', '.aws', '.gnupg'].map(dir => join(home, dir).toLowerCase())]
  if (!isAbsolute(cwd) || cwd === '/' || path === home.toLowerCase() || home.toLowerCase().startsWith(path + '/') ||
      path === '/private/tmp' || path.startsWith('/private/tmp/fishpond-agy-') || path.split('/').includes('.git') ||
      reserved.some(dir => path === dir || path.startsWith(dir + '/') || dir.startsWith(path + '/')) ||
      realpathSync.native(cwd) !== cwd || !lstatSync(cwd).isDirectory()) throw Error('Unsafe workspace')

  const git = join(cwd, '.git')
  const entry = lstatSync(git, { throwIfNoEntry: false })
  if (!entry || entry.isDirectory()) return
  // A project-controlled .git file alone cannot authorize arbitrary host reads.
  const target = /^gitdir: ([^\0\r\n]+)$/.exec(pointer(git))?.[1]
  if (!target) throw Error('Unsafe git pointer')
  const gitdir = resolve(cwd, target)
  if (!/\/\.git\/worktrees\/[^/]+$/i.test(gitdir) || realpathSync.native(gitdir) !== gitdir ||
      !lstatSync(gitdir).isDirectory()) throw Error('Unsafe worktree gitdir')
  if (resolve(gitdir, pointer(join(gitdir, 'gitdir'))) !== git) throw Error('Mismatched worktree gitdir')
  return gitdir
}

export function seatbeltArgs(binary: string, root: string, workspace?: string, gitdir?: string) {
  const args = ['-D', 'BIN=' + binary, '-D', 'BIN_DIR=' + dirname(binary), '-D', 'PRIVATE=' + root]
  let profile = `${base}
(allow process-fork)
(allow signal process-info* (target same-sandbox))
(allow file-read-metadata file-test-existence (subpath "/System") (subpath "/Library")
  (subpath "/usr") (subpath "/private") (subpath "/etc") (subpath "/var") (subpath "/tmp")
  (subpath (param "BIN_DIR")))
(allow file-read* file-test-existence (literal "/etc/hosts" "/private/etc/hosts"
  "/etc/resolv.conf" "/private/etc/resolv.conf" "/private/var/run/resolv.conf"))
(allow network-outbound (remote ip "*:*") (literal "/private/var/run/mDNSResponder"))
(allow network-bind network-inbound (local ip "localhost:*"))
(allow mach-lookup
  (global-name "com.apple.SystemConfiguration.DNSConfiguration")
  (global-name "com.apple.trustd.agent") (global-name "com.apple.trustd"))
(allow file-read* file-test-existence file-write* (subpath (param "PRIVATE")))
(deny file-write-unlink (literal (param "PRIVATE")))
(deny file-write-mode file-write-flags (subpath (param "PRIVATE")))
(deny file-link)`
  if (workspace) {
    args.push('-D', 'WORKSPACE=' + workspace)
    profile += `
(allow file-read-metadata file-test-existence (literal "/private/var/select/sh"))
(allow process-exec file-read* file-test-existence file-map-executable (literal "/bin/sh" "/bin/bash"))
(allow file-read* file-test-existence file-write* (subpath (param "WORKSPACE")))
(deny file-write-unlink (literal (param "WORKSPACE")))
(deny file-write* (regex #"/[.][gG][iI][tT](/|$)"))`
    if (gitdir) {
      args.push('-D', 'GITDIR=' + gitdir)
      profile += '\n(allow file-read* file-test-existence (subpath (param "GITDIR")))'
    }
  }
  return [...args, '-p', profile, binary, 'acp']
}
