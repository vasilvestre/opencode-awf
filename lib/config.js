import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

export function readPackName(file) {
  try {
    const line = readFileSync(file, 'utf8')
      .split(/\r?\n/)
      .find((entry) => entry.startsWith('DOTS_PACK='))
    return line ? line.slice('DOTS_PACK='.length).trim() : ''
  } catch {
    return ''
  }
}

// A dots checkout links ~/.config/awf/workflows to <dots>/workflows. Resolve
// the link so workflows find their bin/ scripts without a personal path.
export function deriveDotsHome(workflowsDir) {
  try {
    const real = realpathSync(workflowsDir)
    const candidate = dirname(real)
    if (existsSync(join(candidate, 'bin', 'model'))) return candidate
  } catch {
    // not a dots symlink
  }
  return ''
}

export function resolveConfig(ctx) {
  const options = ctx.options ?? {}
  const home = homedir()
  const packsDir = resolve(options.packsDir || join(home, '.local', 'share', 'awf', 'workflow-packs'))
  const workflowsDir = resolve(options.workflowsDir || join(home, '.config', 'awf', 'workflows'))
  const pack = options.pack || process.env.DOTS_PACK || readPackName(join(home, '.config', 'dots', 'pack.env'))
  const dotsHome = options.dotsHome || process.env.DOTS_HOME || deriveDotsHome(workflowsDir)
  const stateDir = options.stateDir || process.env.STATE_DIR || (dotsHome ? join(dotsHome, 'state') : '')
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
