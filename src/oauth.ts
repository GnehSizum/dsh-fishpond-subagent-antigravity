import { execFile } from 'node:child_process'
import { constants, mkdirSync, mkdtempSync, openSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const limit = 64 * 1024
export type TokenProvider = (signal: AbortSignal) => Buffer | Promise<Buffer>

function lookup(signal: AbortSignal): Promise<Buffer> {
  if (process.platform === 'darwin') return keychainToken(signal)
  if (process.platform !== 'linux') throw Error('OAuth unavailable')
  const { DBUS_SESSION_BUS_ADDRESS, XDG_RUNTIME_DIR, HOME } = process.env
  return readSecret(signal, '/usr/bin/secret-tool', ['lookup', 'service', 'gemini', 'username', 'antigravity'],
    { DBUS_SESSION_BUS_ADDRESS, XDG_RUNTIME_DIR, HOME, PATH: '/usr/bin:/bin' })
}

function readSecret(signal: AbortSignal, command: string, args: string[], env: NodeJS.ProcessEnv): Promise<Buffer> {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const child = execFile(command, args, {
      cwd: '/', env,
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

// Host-only candidate for the unified login slot. Never run security inside Seatbelt.
export async function keychainToken(signal: AbortSignal) {
  if (process.platform !== 'darwin') throw Error('OAuth unavailable')
  const bytes = await readSecret(signal, '/usr/bin/security',
    ['find-generic-password', '-s', 'gemini', '-a', 'antigravity-unified', '-w'], {})
  const prefix = 'go-keyring-base64:'
  if (bytes.indexOf(prefix) !== 0) return bytes
  try {
    // Decode go-keyring's envelope in place without retaining secrets in JS strings.
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
    let bits = 0, value = 0, length = 0
    for (const byte of bytes.subarray(prefix.length)) {
      if (byte === 61 || byte === 10) break
      const digit = alphabet.indexOf(String.fromCharCode(byte))
      if (digit < 0) throw Error('Invalid OAuth')
      value = (value << 6) | digit
      bits += 6
      if (bits >= 8) {
        bits -= 8
        bytes[length++] = value >> bits
      }
    }
    return Buffer.from(bytes.subarray(0, length))
  } finally { bytes.fill(0) }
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
    const mac = process.platform === 'darwin'
    const root = mkdtempSync(mac ? '/private/tmp/fishpond-agy-' : '/tmp/fishpond-agy-home-')
    const home = mac ? join(root, 'home') : root
    const dir = join(home, '.gemini/antigravity-cli')
    const file = join(dir, 'antigravity-oauth-token')
    const cleanup = () => {
      try { rmSync(root, { recursive: true, force: true, maxRetries: 3 }) }
      catch {
        // A failure elsewhere in the tree must not leave the credential behind.
        if (realpathSync.native(dir) === dir) unlinkSync(file)
        throw Error('Private HOME cleanup failed')
      }
    }
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      if (mac) {
        for (const child of ['tmp', 'data', 'review']) mkdirSync(join(root, child), { mode: 0o700 })
      }
      writeFileSync(file, token, { mode: 0o600, flag: 'wx' })
      const fd = openSync(home, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
      return { fd, home, root, cleanup }
    } catch (error) {
      cleanup()
      throw error
    }
  } finally {
    bytes.fill(0)
  }
}
