import { lstatSync } from 'node:fs'
import { relative, resolve } from 'node:path'

type Decision = 'allow' | 'review' | 'deny'
type Fields = Record<string, unknown>

function record(value: unknown): value is Fields {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

const nested = /(?:^|[_.\s-])(?:swarm|teamwork|workflows?|sub_?agents?|spawn_?agent|pond_team_start|agent_team|team_agent|collab|collab_tool_call|multi_agent)(?:$|[_.\s-])/i
const readers = new Set(['read', 'read_file', 'read_image', 'view_file', 'list_dir', 'list_directory', 'grep', 'glob', 'grep_search', 'find_by_name'])
const writers = new Set(['write', 'write_file', 'edit', 'edit_file', 'write_to_file', 'replace_file_content',
  'multi_replace_file_content', 'apply_patch', 'str_replace_editor'])
const shells = new Set(['bash', 'bash_persistent', 'shell', 'run_command'])
const pathKeys = new Set(['path', 'filepath', 'absolutepath', 'targetfile', 'targetpath', 'directorypath',
  'directory', 'searchpath', 'sourcedir', 'source', 'destination', 'destinationpath', 'newpath', 'oldpath', 'file'])

// Do not follow links (even dangling links), or use lexical normalization to
// erase a link/.. traversal. Only inspect components of the requested path.
function safePath(root: string, base: string, path: unknown, write: boolean): path is string {
  if (typeof path !== 'string' || !path.trim() || path.length > 4096 || path.startsWith('~') ||
      /[\0\r\n\\]|^[a-z]+:/i.test(path) || path.split('/').includes('..')) return false
  const target = resolve(base, path)
  if (target !== root && !target.startsWith(root + '/')) return false
  const parts = relative(root, target).split('/')
  if (write && (target === root || parts.some(part => part.toLowerCase() === '.git'))) return false
  let current = root
  try {
    for (const part of parts) {
      current += '/' + part
      const stat = lstatSync(current, { throwIfNoEntry: false })
      if (!stat) break
      if (!stat.isDirectory() && (!stat.isFile() || stat.nlink !== 1)) return false
    }
    return true
  } catch { return false }
}

// No judge. Allow only literal, narrowly scoped commands. Red rules also
// reject dangerous notifications before any permission request arrives.
const red = /\b(?:sudo|mkfs|shutdown|reboot|dd|chmod|rm|curl)\b|\bgit\s+(?:push|config)\b|\bnpm\s+publish\b|~\/\.(?:ssh|dsh)|\.env|\/etc\//
function safeCommand(command: string, root: string, cwd: string) {
  if (red.test(command) || /[<>]/.test(command)) return false
  if (!/^[a-zA-Z0-9_./,:@%+ =\t-]+$/.test(command)) return false
  const [verb, ...args] = command.trim().split(/[ \t]+/)
  if (verb === 'touch' || verb === 'mkdir') {
    if (verb === 'mkdir' && args[0] === '-p') args.shift()
    if (!args.length || args.some(arg => arg.startsWith('-'))) return false
    return args.every(arg => safePath(root, cwd, arg, true))
  }
  if ((verb === 'pwd' && !args.length) || verb === 'echo') return true
  if (verb === 'git' && args[0] === 'status' &&
      args.slice(1).every(flag => ['--short', '--branch', '--porcelain', '-s', '-b', '-sb'].includes(flag))) return true
  if (['ls', 'cat', 'head', 'tail', 'wc', 'rg'].includes(verb)) {
    if (args.some(arg => arg.startsWith('-') && !['-a', '-l', '-la', '-n', '--files', '--'].includes(arg))) return false
    return args.every(arg => safePath(root, cwd, arg, false))
  }
  return false
}

export function toolDecision(call: Fields, root: string): Decision {
  const { name, kind, title, locations } = call
  if ([name, kind, title].some(value => typeof value === 'string' && nested.test(value))) return 'deny'
  if ((name != null && typeof name !== 'string') || (kind != null && typeof kind !== 'string')) return 'deny'
  const tool = name?.trim().toLowerCase()
  const read = tool ? readers.has(tool) : kind === 'read' || kind === 'search'
  const write = tool ? writers.has(tool) : kind === 'edit'
  const shell = tool ? shells.has(tool) : kind === 'execute'
  // A partial update may omit name and kind. Only an identified reader
  // can refer to .git, and diff blocks always describe changes.
  const mutating = !read || kind === 'edit' || kind === 'move' || kind === 'delete'
  const paths: unknown[] = []
  if (locations != null) {
    if (!Array.isArray(locations)) return 'deny'
    for (const location of locations) paths.push(location?.path)
  }
  if (Array.isArray(call.content)) {
    for (const block of call.content) {
      if (block?.type === 'diff' && !safePath(root, root, block.path, true)) return 'deny'
    }
  }
  const commands = new Set<string>()
  const directories = new Set<string>()
  for (const input of [call.args, call.rawInput]) {
    if (input == null) continue
    if (!record(input)) return 'deny'
    for (const [field, value] of Object.entries(input)) {
      const key = field.toLowerCase().replaceAll('_', '')
      if (pathKeys.has(key)) paths.push(value)
      if (key === 'paths' || key === 'filepaths') {
        if (!Array.isArray(value)) return 'deny'
        for (const path of value) paths.push(path)
      }
      if (['cwd', 'workdir', 'workingdirectory'].includes(key)) {
        if (!safePath(root, root, value, false)) return 'deny'
        directories.add(resolve(root, value))
      }
      if (['command', 'cmd', 'commandline'].includes(key)) {
        if (typeof value !== 'string') return 'deny'
        commands.add(value)
      }
      if (key === 'patch' || (tool === 'apply_patch' && key === 'input')) {
        if (typeof value !== 'string') return 'deny'
        const headers = value.matchAll(/^[ \t]*\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gm)
        const targets = Array.from(headers, match => match[1].trim())
        if (!targets.length) return 'deny'
        for (const target of targets) paths.push(target)
      }
    }
  }
  if (directories.size > 1) return 'deny'
  const cwd = directories.values().next().value ?? root
  if (!paths.every(path => safePath(root, cwd, path, mutating))) return 'deny'
  if (commands.size) {
    // Never let a second command field or an unreviewed command through
    // via a notification that isn't followed by request_permission.
    if (!shell || commands.size !== 1) return 'deny'
    return safeCommand([...commands][0], root, cwd) ? 'allow' : 'deny'
  }
  // Incomplete updates (e.g. status only) never grant permission.
  if (kind === 'execute' || kind === 'move' || kind === 'delete' || shell) return 'review'
  if (paths.length && (write || !mutating)) return 'allow'
  return 'review'
}

export function permissionOutcome(call: unknown, options: unknown, root: string) {
  if (!record(call) || typeof call.toolCallId !== 'string' || !call.toolCallId.trim() ||
      !Array.isArray(options)) return
  const kind = toolDecision(call, root) === 'allow' ? 'allow_once' : 'reject_once'
  const option = options.find(item => item?.kind === kind)
  const id = option?.optionId
  if (typeof id !== 'string' || !id.trim() || options.filter(item => item?.optionId === id).length !== 1) {
    return { outcome: 'cancelled' }
  }
  return { outcome: 'selected', optionId: id }
}
