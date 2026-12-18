import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

export function resolveConfig(ctx) {
  const options = ctx.options ?? {}
  const home = homedir()
  const packsDir = resolve(options.packsDir || join(home, '.local', 'share', 'awf', 'workflow-packs'))
  const workflowsDir = resolve(options.workflowsDir || join(home, '.config', 'awf', 'workflows'))
  const pack = options.pack || process.env.AWF_PACK || ''
  // Passed through to workflow shell steps as DOTS_HOME; never guessed from the machine.
  const dotsHome = options.dotsHome || process.env.DOTS_HOME || ''
  const stateDir = options.stateDir || process.env.STATE_DIR || ''
  const dataDir = resolve(options.dataDir || join(home, '.local', 'share', 'opencode', 'awf'))
  return {
    enabled: options.enabled !== false,
    awfBin: options.awfBin || 'awf',
    packsDir,
    workflowsDir,
    pack,
    dotsHome,
    stateDir,
    dataDir,
    shimDir: resolve(options.shimDir || join(dataDir, 'bin')),
    skills: options.skills !== false,
    gaps: options.gaps !== false,
    stepTimeoutMs: Number.isFinite(options.stepTimeoutMs) ? options.stepTimeoutMs : 1_800_000,
  }
}
