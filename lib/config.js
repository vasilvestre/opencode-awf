import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const DEFAULT_WORKER_DENY = [
  'hashline_edit',
  'lsp_diagnostics',
  'php_diagnostics',
  'php_definition',
  'php_references',
  'php_hover',
  'todowrite',
]

function workerDenyList(value) {
  if (value === false) return []
  if (Array.isArray(value)) return value.filter((name) => typeof name === 'string' && name.length > 0)
  return [...DEFAULT_WORKER_DENY]
}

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
    explicitPacks: Boolean(options.packsDir),
    workflowsDir,
    pack,
    dotsHome,
    stateDir,
    dataDir,
    shimDir: resolve(options.shimDir || join(dataDir, 'bin')),
    skills: options.skills !== false,
    workerSkills: options.workerSkills === true,
    workerDeny: workerDenyList(options.workerDeny),
    workerSession: options.workerSession === 'step' ? 'step' : 'run',
    progressIntervalMs:
      Number.isFinite(options.progressIntervalMs) && options.progressIntervalMs > 0
        ? options.progressIntervalMs
        : 5000,
    gaps: options.gaps !== false,
    historyDb: resolve(options.historyDb || join(process.env.XDG_DATA_HOME || join(home, '.local', 'share'), 'opencode', 'opencode.db')),
    // Sessions of automations and throwaway directories say nothing about habits.
    gapsIgnore: [
      tmpdir(),
      ...(stateDir ? [resolve(stateDir)] : []),
      ...(Array.isArray(options.gapsIgnore) ? options.gapsIgnore.filter((part) => typeof part === 'string' && part) : []),
    ],
    stepTimeoutMs: Number.isFinite(options.stepTimeoutMs) ? options.stepTimeoutMs : 1_800_000,
    waitTimeoutMs:
      Number.isFinite(options.waitTimeoutMs) && options.waitTimeoutMs > 0 ? options.waitTimeoutMs : 1_800_000,
  }
}
