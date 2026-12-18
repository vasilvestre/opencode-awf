import { execFile, spawn } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import {
  accessSync,
  closeSync,
  constants,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { delimiter, join } from 'node:path'
import { promisify } from 'node:util'
import { ensureShim } from './shim.js'

const runFile = promisify(execFile)

export function resolveExecutable(name, pathEnv = process.env.PATH ?? '', skipDirs = []) {
  if (!name) return ''
  if (name.includes('/')) return existsSync(name) ? name : ''
  const skipped = new Set(skipDirs)
  for (const dir of String(pathEnv).split(delimiter)) {
    if (!dir || skipped.has(dir)) continue
    const candidate = join(dir, name)
    try {
      accessSync(candidate, constants.X_OK)
      if (statSync(candidate).isFile()) return candidate
    } catch {
      // keep looking
    }
  }
  return ''
}

function stringInput(value) {
  if (value === undefined || value === null) return ''
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  return String(value)
}

async function ghHeadSha(repo, pr, cwd) {
  try {
    const { stdout } = await runFile(
      'gh',
      ['pr', 'view', String(pr), '--repo', repo, '--json', 'headRefOid', '--jq', '.headRefOid'],
      { cwd, timeout: 15000 },
    )
    const sha = String(stdout).trim().split(/\r?\n/).at(-1)?.trim() ?? ''
    return /^[0-9a-fA-F]{7,40}$/.test(sha) ? sha : ''
  } catch {
    return ''
  }
}

export async function prepareInputs(workflow, rawInputs = {}, { cwd = process.cwd() } = {}) {
  if (rawInputs !== undefined && (rawInputs === null || typeof rawInputs !== 'object' || Array.isArray(rawInputs))) {
    throw new Error('inputs must be an object of key=value strings')
  }
  const allowed = new Map(workflow.inputs.map((input) => [input.name, input]))
  const inputs = {}
  for (const [key, value] of Object.entries(rawInputs ?? {})) {
    if (!allowed.has(key)) {
      throw new Error(`unknown input "${key}" for ${workflow.name}; allowed: ${[...allowed.keys()].join(', ') || 'none'}`)
    }
    const text = stringInput(value)
    if (text.includes('\0')) throw new Error(`input "${key}" contains a NUL byte`)
    if (text !== '') inputs[key] = text
  }

  if (allowed.has('provider') && !inputs.provider) inputs.provider = 'opencode'
  if (inputs.provider && inputs.provider !== 'opencode') {
    throw new Error('in-session workflow steps only support provider=opencode')
  }

  if (inputs.issue && allowed.has('ticket') && !inputs.ticket && /^[A-Z][A-Z0-9_]*-[0-9]+$/.test(inputs.issue)) {
    inputs.ticket = inputs.issue
  }
  if (workflow.name === 'fix-issue' && allowed.has('self_review') && !inputs.self_review) {
    inputs.self_review = 'on'
  }
  if (allowed.has('sha') && !inputs.sha && inputs.repo && inputs.pr) {
    const sha = await ghHeadSha(inputs.repo, inputs.pr, cwd)
    if (sha) inputs.sha = sha
  }

  const missing = workflow.inputs
    .filter((input) => input.required && input.default === undefined && !(input.name in inputs))
    .map((input) => input.name)
  if (missing.length) {
    throw new Error(`missing required input${missing.length > 1 ? 's' : ''} for ${workflow.name}: ${missing.join(', ')}`)
  }
  return inputs
}

export function tailLog(file, maxLines = 20) {
  try {
    const size = statSync(file).size
    const start = Math.max(0, size - 8192)
    const fd = openSync(file, 'r')
    try {
      const buffer = Buffer.alloc(8192)
      const bytes = readSync(fd, buffer, 0, 8192, start)
      return buffer.subarray(0, bytes).toString('utf8').split(/\r?\n/).filter(Boolean).slice(-maxLines).join('\n')
    } finally {
      closeSync(fd)
    }
  } catch {
    return ''
  }
}

export function createRunManager({ ctx, config, broker, log = () => {} }) {
  const runs = new Map()
  const activeSessions = new Map()
  const realOpenCode =
    config.opencodeBin || resolveExecutable('opencode', process.env.PATH, [config.shimDir]) || ''

  mkdirSync(config.dataDir, { recursive: true })
  const runsDir = join(config.dataDir, 'runs')
  mkdirSync(runsDir, { recursive: true })
  const stateCwd = config.stateDir && existsSync(config.stateDir)
    ? config.stateDir
    : config.dotsHome && existsSync(config.dotsHome)
      ? config.dotsHome
      : process.cwd()

  function isWorkflowActive(sessionID) {
    return (activeSessions.get(sessionID) ?? 0) > 0
  }

  function persist(run) {
    writeFileSync(join(runsDir, `${run.id}.json`), `${JSON.stringify(run, null, 2)}\n`)
  }

  function finish(run, status, extra = {}) {
    if (run.status !== 'running') return
    run.status = status
    run.endedAt = new Date().toISOString()
    Object.assign(run, extra)
    broker.unregister(run.token)
    const count = (activeSessions.get(run.sessionID) ?? 1) - 1
    if (count <= 0) activeSessions.delete(run.sessionID)
    else activeSessions.set(run.sessionID, count)
    try {
      persist(run)
    } catch {
      // status file is best effort
    }
    log('run', { runID: run.id, workflow: run.workflow, status, exitCode: run.exitCode ?? null })
  }

  async function start({ workflow, inputs, sessionID }) {
    if (!sessionID) throw new Error('no session id on the tool call')
    if (isWorkflowActive(sessionID)) throw new Error('a workflow is already running in this session')
    if (!broker?.url) throw new Error('the in-session broker is not listening')

    const prepared = await prepareInputs(workflow, inputs, { cwd: stateCwd })
    ensureShim(config.shimDir)
    const id = randomUUID()
    const token = randomBytes(24).toString('hex')
    const logPath = join(runsDir, `${id}.log`)
    const run = {
      id,
      workflow: workflow.name,
      pack: workflow.pack || '',
      sessionID,
      token,
      inputs: Object.keys(prepared),
      startedAt: new Date().toISOString(),
      endedAt: null,
      status: 'running',
      exitCode: null,
      logPath,
    }
    runs.set(id, run)
    activeSessions.set(sessionID, (activeSessions.get(sessionID) ?? 0) + 1)
    broker.register(token, { sessionID, runID: id, workflow: workflow.name })
    persist(run)

    const pathParts = [config.shimDir]
    if (config.dotsHome) pathParts.push(join(config.dotsHome, 'bin', 'shim'), join(config.dotsHome, 'bin'))
    if (process.env.PATH) pathParts.push(process.env.PATH)
    const env = {
      ...process.env,
      ...(config.dotsHome ? { DOTS_HOME: config.dotsHome } : {}),
      ...(config.stateDir ? { STATE_DIR: config.stateDir } : {}),
      PATH: pathParts.join(delimiter),
      OPENCODE_AWF_BROKER: broker.url,
      OPENCODE_AWF_TOKEN: token,
      OPENCODE_AWF_SESSION: sessionID,
      ...(realOpenCode ? { OPENCODE_AWF_REAL_BIN: realOpenCode } : {}),
    }
    if (config.stateDir) mkdirSync(config.stateDir, { recursive: true })

    const args = ['run', workflow.path]
    for (const [key, value] of Object.entries(prepared)) args.push('--input', `${key}=${value}`)
    let fd
    try {
      fd = openSync(logPath, 'a')
      const child = spawn(config.awfBin, args, {
        cwd: stateCwd,
        env,
        stdio: ['ignore', fd, fd],
      })
      child.on('error', (error) => finish(run, 'failed', { error: error?.message ?? String(error) }))
      child.on('exit', (code, signal) => {
        finish(run, code === 0 ? 'completed' : 'failed', { exitCode: code, signal: signal ?? null })
      })
    } catch (error) {
      finish(run, 'failed', { error: error?.message ?? String(error) })
      throw error
    } finally {
      if (fd !== undefined) closeSync(fd)
    }
    log('run', { runID: id, workflow: workflow.name, status: 'started', sessionID })
    return { runId: id, workflow: workflow.name, status: 'running', logPath }
  }

  function recentRuns(limit = 10) {
    const list = [...runs.values()].sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)))
    if (list.length) return list.slice(0, limit)
    const disk = []
    try {
      for (const name of readdirSync(runsDir)) {
        if (!name.endsWith('.json')) continue
        try {
          disk.push(JSON.parse(readFileSync(join(runsDir, name), 'utf8')))
        } catch {
          // skip a torn record
        }
      }
    } catch {
      return []
    }
    return disk.sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt))).slice(0, limit)
  }

  return {
    start,
    isWorkflowActive,
    recentRuns,
    runsDir,
  }
}
