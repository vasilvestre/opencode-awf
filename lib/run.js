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
import { formatRunResult, readRunDetails } from './result.js'
import { ensureShim } from './shim.js'

const runFile = promisify(execFile)

// Shared with index.js, which registers this agent in setup.
export const WORKER_AGENT = 'awf-worker'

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

  function isWorkflowActive(sessionID) {
    return (activeSessions.get(sessionID) ?? 0) > 0
  }

  function persist(run) {
    writeFileSync(join(runsDir, `${run.id}.json`), `${JSON.stringify(run, null, 2)}\n`)
  }

  function notifyParent(run, status, extra = {}, details = {}) {
    const worker = run.workerSessionID
    if (!worker || typeof ctx?.session?.synthetic !== 'function') return
    const state = status === 'completed' ? 'completed' : 'error'
    const failure = status === 'completed'
      ? ''
      : extra.error
        ? String(extra.error)
        : extra.exitCode !== undefined && extra.exitCode !== null
          ? `exit ${extra.exitCode}`
          : ''
    const description = `AWF ${run.workflow}`
    const text = formatRunResult({
      workflow: run.workflow,
      runId: run.id,
      status,
      failure,
      workflowId: details.workflowId,
      loopPasses: details.loopPasses,
      summary: details.summary,
      urls: details.urls,
      logPath: run.logPath,
      parentSessionID: run.sessionID,
      workerSessionID: worker,
    })
    Promise.resolve()
      .then(() =>
        ctx.session.synthetic({
          sessionID: run.sessionID,
          text: `<background-result kind="subagent" sessionID="${worker}" state="${state}" description="${description}">\n${text}\n</background-result>`,
          description,
          metadata: {
            source: 'awf',
            runId: run.id,
            workflow: run.workflow,
            workerSessionID: worker,
            status,
            ...(details.workflowId ? { workflowId: details.workflowId } : {}),
          },
        }),
      )
      .catch(() => {})
  }

  function holdSession(sessionID) {
    activeSessions.set(sessionID, (activeSessions.get(sessionID) ?? 0) + 1)
  }

  function releaseSession(sessionID) {
    const count = (activeSessions.get(sessionID) ?? 1) - 1
    if (count <= 0) activeSessions.delete(sessionID)
    else activeSessions.set(sessionID, count)
  }

  async function createWorkerSession(workflow, sessionID) {
    if (typeof ctx?.session?.create !== 'function') return ''
    const parent =
      typeof ctx.session.get === 'function'
        ? await ctx.session.get({ sessionID }).catch(() => undefined)
        : undefined
    const created = await ctx.session.create({
      title: `AWF ${workflow.name}`,
      agent: WORKER_AGENT,
      ...(parent?.model ? { model: parent.model } : {}),
      metadata: { source: 'awf', workflow: workflow.name, parentSessionID: sessionID },
    })
    return created?.id ?? ''
  }

  function finish(run, status, extra = {}) {
    if (run.status !== 'running') return
    run.status = status
    run.endedAt = new Date().toISOString()
    Object.assign(run, extra)
    broker.unregister(run.token)
    releaseSession(run.sessionID)
    if (run.workerSessionID) releaseSession(run.workerSessionID)
    try {
      persist(run)
    } catch {
      // status file is best effort
    }
    log('run', { runID: run.id, workflow: run.workflow, status, exitCode: run.exitCode ?? null })
    const details = run.workerSessionID ? readRunDetails(run) : {}
    notifyParent(run, status, extra, details)
  }

  async function start({ workflow, inputs, sessionID }) {
    if (!sessionID) throw new Error('no session id on the tool call')
    if (isWorkflowActive(sessionID)) throw new Error('a workflow is already running in this session')
    if (!broker?.url) throw new Error('the in-session broker is not listening')
    if (config.stateDir) mkdirSync(config.stateDir, { recursive: true })
    const cwd = config.stateDir || process.cwd()
    const prepared = await prepareInputs(workflow, inputs, { cwd })
    ensureShim(config.shimDir)
    const workerSessionID = await createWorkerSession(workflow, sessionID)
    const target = workerSessionID || sessionID
    const id = randomUUID()
    const token = randomBytes(24).toString('hex')
    const logPath = join(runsDir, `${id}.log`)
    const run = {
      id,
      workflow: workflow.name,
      pack: workflow.pack || '',
      sessionID,
      ...(workerSessionID ? { workerSessionID } : {}),
      token,
      inputs: Object.keys(prepared),
      startedAt: new Date().toISOString(),
      endedAt: null,
      status: 'running',
      exitCode: null,
      logPath,
    }
    runs.set(id, run)
    holdSession(sessionID)
    if (workerSessionID) holdSession(workerSessionID)
    broker.register(token, { sessionID: target, runID: id, workflow: workflow.name })
    persist(run)

    const pathParts = [config.shimDir]
    if (process.env.PATH) pathParts.push(process.env.PATH)
    const env = {
      ...process.env,
      ...(config.dotsHome ? { DOTS_HOME: config.dotsHome } : {}),
      ...(config.stateDir ? { STATE_DIR: config.stateDir } : {}),
      PATH: pathParts.join(delimiter),
      OPENCODE_AWF_BROKER: broker.url,
      OPENCODE_AWF_TOKEN: token,
      OPENCODE_AWF_SESSION: target,
      ...(realOpenCode ? { OPENCODE_AWF_REAL_BIN: realOpenCode } : {}),
    }

    const args = ['run', workflow.path]
    for (const [key, value] of Object.entries(prepared)) args.push('--input', `${key}=${value}`)
    let fd
    try {
      fd = openSync(logPath, 'a')
      const child = spawn(config.awfBin, args, {
        cwd,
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
    return {
      runId: id,
      workflow: workflow.name,
      status: 'running',
      logPath,
      ...(workerSessionID ? { workerSessionID } : {}),
    }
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
