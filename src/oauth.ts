import { execFile } from 'node:child_process'
import { constants, mkdirSync, mkdtempSync, openSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const limit = 64 * 1024
export type TokenProvider = (signal: AbortSignal) => Buffer | Promise<Buffer>

function lookup(signal: AbortSignal): Promise<Buffer> {
  const { DBUS_SESSION_BUS_ADDRESS, XDG_RUNTIME_DIR, HOME } = process.env
  return new Promise((resolve, reject) => {
    const child = execFile('/usr/bin/secret-tool', ['lookup', 'service', 'gemini', 'username', 'antigravity'], {
      cwd: '/', env: { DBUS_SESSION_BUS_ADDRESS, XDG_RUNTIME_DIR, HOME, PATH: '/usr/bin:/bin' },
      encoding: 'buffer', timeout: 3000, killSignal: 'SIGKILL', maxBuffer: limit,
    }, (error, stdout) => {
      signal.removeEventListener('abort', abort)
      if (error || signal.aborted) {
        if (Buffer.isBuffer(stdout)) stdout.fill(0)
        reject(Error('OAuth unavailable'))
      } else resolve(stdout)
    })
    const abort = () => { child.kill('SIGKILL') }
    signal.addEventListener('abort', abort, { once: true })
  })
}

export async function privateHome(signal: AbortSignal, provider: TokenProvider = lookup) {
  signal.throwIfAborted()
  const bytes = await provider(signal)
  if (!Buffer.isBuffer(bytes)) throw Error('Invalid OAuth')
  try {
    signal.throwIfAborted()
    if (bytes.length > limit || !bytes.some(b => b > 32)) throw Error('Invalid OAuth')
    // secret-tool may append a newline. Keep the credential out of JS strings.
    const token = bytes.at(-1) === 10 ? bytes.subarray(0, -1) : bytes
    const home = mkdtempSync('/tmp/fishpond-agy-home-')
    const cleanup = () => rmSync(home, { recursive: true, force: true, maxRetries: 3 })
    try {
      const dir = join(home, '.gemini/antigravity-cli')
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      writeFileSync(join(dir, 'antigravity-oauth-token'), token, { mode: 0o600, flag: 'wx' })
      const fd = openSync(home, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
      return { fd, cleanup }
    } catch (error) {
      cleanup()
      throw error
    }
  } finally {
    bytes.fill(0)
  }
}
