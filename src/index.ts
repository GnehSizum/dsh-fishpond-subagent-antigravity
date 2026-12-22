import type { Context } from '@deepseek-ai/cordis'
import { NO_START_CAPABILITIES } from '@deepseek-ai/dsh-subagent'
import z from '@deepseek-ai/schemastery'
import { DEFAULT_TIMEOUT_MS, checkTimeout, startAgyRun, type Isolation } from './run.ts'

export const name = 'dsh-fishpond-subagent-antigravity'
export const inject = ['subagents']
const defaultProvider = 'fishpond-antigravity'

export interface Config {
  providerName?: string
  isolation?: Isolation
  timeoutMs?: number
}

export const Config: z<Config> = z.object({
  providerName: z.string().min(1).default(defaultProvider),
  isolation: z.union(['workspace-write', 'empty']).default('workspace-write'),
  timeoutMs: z.number().default(DEFAULT_TIMEOUT_MS),
})

export function apply(ctx: Context, config: Config): void {
  const providerName = config.providerName ?? defaultProvider
  if (!providerName.trim()) throw Error('Invalid providerName')
  const timeoutMs = checkTimeout(config.timeoutMs)
  const { isolation = 'workspace-write' } = config
  if (isolation !== 'workspace-write' && isolation !== 'empty') throw Error('Invalid isolation')
  ctx.subagents.registerProvider({
    name: providerName,
    capabilities: NO_START_CAPABILITIES,
    inheritsParentContext: false,
    start: request => startAgyRun(request, timeoutMs, undefined, isolation),
  })
}
