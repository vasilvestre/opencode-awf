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
  const waiters = new Map()
  const quietRuns = new Set()
  const children = new Map()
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

  function workerSessions(run) {
    if (Array.isArray(run.workerSessionIDs) && run.workerSessionIDs.length) return run.workerSessionIDs.filter(Boolean)
    return run.workerSessionID ? [run.workerSessionID] : []
  }

  function failureText(run) {
    if (run.status === 'completed') return ''
    if (run.error) return String(run.error)
    if (run.exitCode !== undefined && run.exitCode !== null) return `exit ${run.exitCode}`
    if (run.signal) return `signal ${run.signal}`
    return ''
  }

  function renderResult(run, details = {}) {
    return formatRunResult({
      workflow: run.workflow,
      runId: run.id,
      status: run.status,
      failure: failureText(run),
      workflowId: details.workflowId,
      loopPasses: details.loopPasses,
      summary: details.summary,
      urls: details.urls,
      failedSteps: details.failedSteps,
      skipped: details.skipped,
      logPath: run.logPath,
      parentSessionID: run.sessionID,
      workerSessionID: workerSessions(run).join(', '),
    })
  }

  function notifyParent(run, text, details = {}) {
    const workers = workerSessions(run)
    const worker = workers[0] || run.sessionID
    if (typeof ctx?.session?.synthetic !== 'function') return
    const state = run.status === 'completed' && !details.failedSteps?.length ? 'completed' : 'error'
    const description = `AWF ${run.workflow}`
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
            ...(workers.length > 1 ? { workerSessionIDs: workers } : {}),
            status: run.status,
            ...(details.failedSteps?.length ? { failedSteps: details.failedSteps } : {}),
            ...(details.workflowId ? { workflowId: details.workflowId } : {}),
          },
        }),
      )
      .catch(() => {})
  }

  function settleWaiters(runId, payload) {
    const set = waiters.get(runId)
    if (!set) return
    waiters.delete(runId)
    for (const entry of set) entry.resolve(payload)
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
    const details = readRunDetails(run)
    run.failedSteps = details.failedSteps
    broker.unregister(run.token)
    children.delete(run.id)
    releaseSession(run.sessionID)
    for (const worker of new Set(workerSessions(run))) releaseSession(worker)
    try {
      persist(run)
    } catch {
      // status file is best effort
    }
    log('run', { runID: run.id, workflow: run.workflow, status, exitCode: run.exitCode ?? null, failedSteps: run.failedSteps })
    const text = renderResult(run, details)
    const quiet = quietRuns.delete(run.id)
    settleWaiters(run.id, { timedOut: false, run: { ...run }, text, details })
    if (!quiet) notifyParent(run, text, details)
  }

  function waitForRun(runId, { timeoutMs = 0, signal } = {}) {
    const run = runs.get(runId)
    if (!run) return Promise.reject(new Error(`unknown run "${runId}"`))
    if (run.status !== 'running') {
      const details = workerSessions(run).length ? readRunDetails(run) : {}
      return Promise.resolve({ timedOut: false, run: { ...run }, text: renderResult(run, details), details })
    }
    if (signal?.aborted) {
      const error = new Error('wait cancelled')
      error.name = 'AbortError'
      return Promise.reject(error)
    }
    return new Promise((resolve, reject) => {
      let done = false
      let set = waiters.get(runId)
      if (!set) {
        set = new Set()
        waiters.set(runId, set)
      }
      const cleanup = () => {
        if (entry.timer) clearTimeout(entry.timer)
        if (signal && entry.onAbort) signal.removeEventListener('abort', entry.onAbort)
        set.delete(entry)
        if (!set.size) waiters.delete(runId)
      }
      const finish = (payload) => {
        if (done) return
        done = true
        cleanup()
        resolve(payload)
      }
      const fail = (error) => {
        if (done) return
        done = true
        cleanup()
        reject(error)
      }
      const entry = { resolve: finish, fail }
      if (timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          const current = runs.get(runId) ?? run
          finish({ timedOut: true, run: { ...current }, text: '', details: {} })
        }, timeoutMs)
      }
      if (signal) {
        entry.onAbort = () => {
          const error = new Error('wait cancelled')
          error.name = 'AbortError'
          fail(error)
        }
        signal.addEventListener('abort', entry.onAbort, { once: true })
      }
      set.add(entry)
    })
  }

  async function start({ workflow, inputs, sessionID, quiet = false }) {
    if (!sessionID) throw new Error('no session id on the tool call')
    if (isWorkflowActive(sessionID)) throw new Error('a workflow is already running in this session')
    if (!broker?.url) throw new Error('the in-session broker is not listening')
    if (config.stateDir) mkdirSync(config.stateDir, { recursive: true })
    const cwd = config.stateDir || process.cwd()
    const prepared = await prepareInputs(workflow, inputs, { cwd })
    ensureShim(config.shimDir)
    const workerSessionID = await createWorkerSession(workflow, sessionID)
    const workerSessionIDs = workerSessionID ? [workerSessionID] : []
    const target = workerSessionID || sessionID
    const stepSessions = config.workerSession === 'step'
    let agentRequests = 0
    const id = randomUUID()
    const token = randomBytes(24).toString('hex')
    const logPath = join(runsDir, `${id}.log`)
    const run = {
      id,
      workflow: workflow.name,
      pack: workflow.pack || '',
      sessionID,
      ...(workerSessionID ? { workerSessionID } : {}),
      ...(workerSessionIDs.length ? { workerSessionIDs: [...workerSessionIDs] } : {}),
      token,
      inputs: Object.keys(prepared),
      agentSteps: workflow.agentSteps ?? [],
      startedAt: new Date().toISOString(),
      endedAt: null,
      status: 'running',
      exitCode: null,
      logPath,
    }
    runs.set(id, run)
    if (quiet) quietRuns.add(id)
    holdSession(sessionID)
    if (workerSessionID) holdSession(workerSessionID)

    async function sessionForStep() {
      if (!stepSessions) return target
      agentRequests += 1
      if (agentRequests === 1) return target
      const next = await createWorkerSession(workflow, sessionID)
      if (!next) return target
      if (!workerSessionIDs.includes(next)) {
        workerSessionIDs.push(next)
        holdSession(next)
        run.workerSessionIDs = [...workerSessionIDs]
        if (!run.workerSessionID) run.workerSessionID = next
        try {
          persist(run)
        } catch {
          // status file is best effort
        }
      }
      return next
    }

    broker.register(token, {
      sessionID: target,
      runID: id,
      workflow: workflow.name,
      ...(stepSessions ? { sessionForStep } : {}),
    })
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
      // The in-session broker replaces the MCP proxy and its orphan purge.
      // Letting AWF run `opencode mcp list` boots a second location in the
      // state directory, reloads plugins and interrupts the parent tool call.
      AWF_MCP_PROXY_NO_PURGE: process.env.AWF_MCP_PROXY_NO_PURGE || '1',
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
      children.set(id, child)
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

  // Killing awf closes the shim's request, and the broker then interrupts the
  // worker.
  function stop(runId) {
    const run = runs.get(runId)
    if (!run || run.status !== 'running') return false
    children.get(runId)?.kill('SIGTERM')
    return true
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
    stop,
    waitForRun,
    isWorkflowActive,
    recentRuns,
    runsDir,
  }
}
