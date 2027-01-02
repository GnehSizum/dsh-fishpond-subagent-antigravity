import { spawnSync } from 'node:child_process'
import { once } from 'node:events'
import {
  chmodSync, constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { createServer } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { ResolvedSubagentStartRequest } from '@deepseek-ai/dsh-subagent'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { spawnCagedAgy } from '../src/cage.ts'
import { startAgyRun } from '../src/run.ts'
import { sandboxExec, seatbeltArgs, seatbeltWorkspace } from '../src/seatbelt.ts'

const paths = vi.hoisted(() => ({ root: '', temp: '', failCleanup: false }))
vi.mock('node:os', async original => ({
  ...await original<typeof import('node:os')>(), userInfo: () => ({ homedir: paths.root }),
}))
vi.mock('node:fs', async original => {
  const fs = await original<typeof import('node:fs')>()
  return {
    ...fs,
    mkdtempSync: (prefix: string) => prefix === '/private/tmp/fishpond-agy-'
      ? paths.temp = fs.mkdtempSync(join(paths.root, 'private-')) : fs.mkdtempSync(prefix),
    rmSync: (path: string, options: object) => {
      if (paths.failCleanup && path === paths.temp) throw Error('fixture')
      fs.rmSync(path, options)
    },
  }
})
vi.mock('../src/seatbelt.ts', async original => {
  const real = await original<typeof import('../src/seatbelt.ts')>()
  return {
    ...real,
    seatbeltArgs: vi.fn((...params: Parameters<typeof real.seatbeltArgs>) => [
      ...real.seatbeltArgs(...params).slice(0, -1), '--openssl-config=/dev/null', '-e',
      "require('node:child_process').execFileSync('/bin/sh', ['acp'], { stdio: 'inherit' })",
    ]),
  }
})

it('allows metadata and existence checks needed by DNS/TLS without granting content reads', () => {
  const args = seatbeltArgs('/bin/true', '/private/tmp/fixture')
  const profile = args[args.indexOf('-p') + 1]
  expect(args).toContain('BIN_DIR=/bin')
  expect(profile).toContain('(allow file-read-metadata file-test-existence (subpath "/System")')
  expect(profile).toContain('(subpath (param "BIN_DIR")))')
  expect(profile).not.toContain('\n(allow file-read-metadata file-test-existence)')
  expect(profile).toContain('(deny default file-test-existence mach-lookup)')
})

describe.skipIf(process.platform !== 'darwin')('macOS sandbox-exec', () => {
  let binary: string
  let cwd: string
  let outside: string
  const signal = new AbortController().signal
  const synthetic = () => Buffer.from('fixture')
  const tokenPath = () => join(paths.temp, 'home/.gemini/antigravity-cli/antigravity-oauth-token')

  beforeEach(() => {
    paths.root = mkdtempSync(join(process.cwd(), 'node_modules', 'test-seatbelt-'))
    paths.temp = ''
    mkdirSync(join(paths.root, '.local/bin'), { recursive: true })
    binary = join(paths.root, '.local/bin/agy')
    // A real executable with --version support. "agy acp" runs the fixture named acp.
    copyFileSync(process.execPath, binary, constants.COPYFILE_FICLONE)
    chmodSync(binary, 0o700)
    cwd = join(paths.root, 'repo "quoted"')
    mkdirSync(cwd)
    outside = join(paths.root, 'outside')
    writeFileSync(outside, 'outside')
    writeFileSync(join(cwd, 'file'), 'inside')
    symlinkSync(outside, join(cwd, 'link'))
  })

  afterEach(() => {
    paths.failCleanup = false
    rmSync(paths.root, { recursive: true, force: true })
    vi.clearAllMocks()
  })

  it('rejects mismatches, unsafe executables and failed probes before OAuth', async () => {
    const provider = vi.fn(synthetic)
    await expect(spawnCagedAgy(signal, provider, cwd, 'bwrap')).rejects.toThrow('macOS requires Seatbelt')
    chmodSync(binary, 0o777)
    await expect(spawnCagedAgy(signal, provider, cwd)).rejects.toThrow('executable')
    chmodSync(binary, 0o700)
    writeFileSync(binary, 'invalid executable')
    await expect(spawnCagedAgy(signal, provider, cwd)).rejects.toThrow('probe failed')
    expect(provider).not.toHaveBeenCalled()
    expect(paths.temp).toBe('')
  })

  it('keeps production OAuth closed pending real private-HOME authentication', async () => {
    await expect(spawnCagedAgy(signal, undefined, cwd)).rejects.toThrow('OAuth is unverified')
    expect(paths.temp).toBe('')
  })

  it('refuses redirects, home, git paths and forged external gitdirs', () => {
    const git = join(cwd, '.git')
    symlinkSync(paths.root, git)
    for (const dir of ['/', '/private/tmp', paths.root, cwd + '/.', join(cwd, 'link'), cwd]) {
      expect(() => seatbeltWorkspace(dir)).toThrow()
    }
    rmSync(git)
    writeFileSync(git, 'gitdir: ' + paths.root)
    expect(() => seatbeltWorkspace(cwd)).toThrow()
    const other = join(paths.root, 'other/.git/worktrees/repo')
    mkdirSync(other, { recursive: true })
    writeFileSync(git, 'gitdir: ' + other)
    writeFileSync(join(other, 'gitdir'), outside)
    expect(() => seatbeltWorkspace(cwd)).toThrow()
    expect(() => seatbeltWorkspace(other)).toThrow()
  })

  it.each(['repository', 'worktree'])('restricts workspace writes and descendants for a %s', async mode => {
    const git = join(cwd, '.git')
    const metadata = mode === 'repository' ? git : join(paths.root, 'main/.git/worktrees/test')
    mkdirSync(metadata, { recursive: true })
    if (mode === 'worktree') {
      writeFileSync(git, 'gitdir: ' + metadata + '\n')
      writeFileSync(join(metadata, 'gitdir'), git + '\n')
    }
    writeFileSync(join(metadata, 'HEAD'), 'ref')
    mkdirSync(join(cwd, 'nested/.GiT'), { recursive: true })
    writeFileSync(join(cwd, 'acp'), `
      [ "$(<file)" = inside ] || exit 1
      echo ok >written || exit 2
      echo ok >"$TMPDIR/write" && echo ok >"$ANTIGRAVITY_APP_DATA_DIR/write" && echo ok >"$HOME/write" || exit 3
      : <"$HOME/.gemini/antigravity-cli/antigravity-oauth-token" || exit 4
      : <'${metadata}/HEAD' || exit 5
      if true <'${outside}' || true <link || true <'${homedir()}' || true </usr/bin/security; then exit 6; fi
      if echo no >'${outside}' || echo no >link || echo no >../escape; then exit 7; fi
      if echo no >'${metadata}/HEAD' || echo no >.git || echo no >.GIT || echo no >.GIT/HEAD; then exit 8; fi
      if echo no >nested/.GiT/new || echo no >nested/.gIT/new; then exit 9; fi
      /bin/sh -c 'echo child >child && ! echo no >../escape && ! echo no >nested/.GiT/new' || exit 10
    `)
    const bytes = synthetic()
    const transport = await spawnCagedAgy(signal, () => bytes, cwd)
    expect(bytes.every(b => b === 0)).toBe(true)
    expect(transport).toMatchObject({ cwd, backend: 'seatbelt' })
    expect(await transport.closed).toBe(true)
    expect(readFileSync(join(cwd, 'written'), 'utf8').trim()).toBe('ok')
    expect(existsSync(join(cwd, 'child'))).toBe(true)
    expect(existsSync(join(paths.root, 'escape'))).toBe(false)
    expect(readFileSync(outside, 'utf8')).toBe('outside')
    expect(readFileSync(join(metadata, 'HEAD'), 'utf8')).toBe('ref')
    expect(existsSync(paths.temp)).toBe(false)
  })

  it('gives empty sessions a private cwd without the workspace or host HOME', async () => {
    const real = await vi.importActual<typeof import('../src/seatbelt.ts')>('../src/seatbelt.ts')
    vi.mocked(seatbeltArgs).mockImplementationOnce((bin, root, workspace) => [
      ...real.seatbeltArgs(bin, root, workspace).slice(0, -1), '--openssl-config=/dev/null', '-e', `
        const fs = require('node:fs')
        if (process.cwd() !== '${root}/review') process.exit(1)
        fs.writeFileSync('test', 'ok')
        if (fs.existsSync('${cwd}/file') || fs.existsSync('${homedir()}')) process.exit(2)
        try { fs.writeFileSync('${cwd}/new', 'no'); process.exit(3) } catch {}`,
    ])
    const transport = await spawnCagedAgy(signal, synthetic)
    expect(transport.cwd).toBe(join(paths.temp, 'review'))
    expect(await transport.closed).toBe(true)
    expect(existsSync(join(cwd, 'new'))).toBe(false)
    expect(existsSync(paths.temp)).toBe(false)
  })

  it('allows outbound IP to a local listener', async () => {
    const server = createServer(socket => socket.end())
    try {
      server.listen(0, '127.0.0.1')
      await once(server, 'listening')
      const address = server.address()
      if (!address || typeof address === 'string') throw Error('Missing port')
      const real = await vi.importActual<typeof import('../src/seatbelt.ts')>('../src/seatbelt.ts')
      const args = real.seatbeltArgs('/usr/bin/nc', cwd).slice(0, -1)
      const result = spawnSync(sandboxExec, [...args, '-4', '-z', 'localhost', String(address.port)],
        { cwd, env: {}, timeout: 3000, stdio: 'ignore' })
      expect(result.status).toBe(0)
    } finally { server.close() }
  })

  it('rolls back after a binary change during OAuth', async () => {
    const bytes = synthetic()
    await expect(spawnCagedAgy(signal, () => {
      rmSync(binary)
      symlinkSync('/bin/sh', binary)
      return bytes
    }, cwd)).rejects.toThrow('changed')
    expect(bytes.every(b => b === 0)).toBe(true)
    expect(existsSync(paths.temp)).toBe(false)
  })

  it('reports an invalid profile at startup and removes the private token', async () => {
    vi.mocked(seatbeltArgs).mockReturnValueOnce(['-p', '(invalid', binary, 'acp'])
    await expect(startAgyRun(request(signal), 3000, (s, dir) => spawnCagedAgy(s, synthetic, dir)))
      .rejects.toThrow('Seatbelt profile or agy acp startup failed')
    expect(paths.temp).not.toBe('')
    expect(existsSync(paths.temp)).toBe(false)
  })

  it('fails closed and unlinks the token even if tree cleanup fails', async () => {
    writeFileSync(join(cwd, 'acp'), 'exit 0')
    paths.failCleanup = true
    const transport = await spawnCagedAgy(signal, synthetic, cwd)
    expect(await transport.closed).toBe(false)
    expect(existsSync(paths.temp)).toBe(true)
    expect(existsSync(tokenPath())).toBe(false)
  })

  function request(signal: AbortSignal): ResolvedSubagentStartRequest {
    return { cwd, signal, parent: {} as ResolvedSubagentStartRequest['parent'], prompt: [{ type: 'text', text: 'test' }] }
  }

  it.each(['timeout', 'cancelled'])('reaps the process group and private directories on %s', async reason => {
    writeFileSync(join(cwd, 'acp'), `
      read -r first
      echo '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentInfo":{"name":"Antigravity ACP Server"}}}'
      read -r second
      exec 3<&0
      /bin/sh -c 'while read -r line; do :; done' <&3 &
      echo "$$ $!" >pids
      echo '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"s","models":{"currentModelId":"gemini-3.5-flash"}}}'
      wait
    `)
    const controller = new AbortController()
    const run = await startAgyRun(request(controller.signal), reason === 'timeout' ? 2500 : 4000,
      (s, dir) => spawnCagedAgy(s, synthetic, dir))
    const pids = readFileSync(join(cwd, 'pids'), 'utf8').trim().split(' ').map(Number)
    try {
      for (const pid of pids) expect(process.kill(pid, 0)).toBe(true)
      for (const dir of ['', 'home', 'tmp', 'data', 'review']) expect(statSync(join(paths.temp, dir)).mode & 0o777).toBe(0o700)
      expect(statSync(tokenPath()).mode & 0o777).toBe(0o600)
      if (reason === 'cancelled') controller.abort()
      expect((await run.result).diagnostic).toContain(reason)
      expect(existsSync(paths.temp)).toBe(false)
      await vi.waitFor(() => {
        for (const pid of pids) expect(() => process.kill(pid, 0)).toThrow(/ESRCH/)
      })
    } finally { await run.dispose() }
  })
})
