import { closeSync, openSync, readFileSync, readSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const MAX_LOG_HEAD = 64 * 1024
const URL_PATTERN = /https?:\/\/[^\s<>"']+/g
const ITERATIONS_PATTERN = /\bcompleted\s+(\d+)\s+iterations?\b/i
const SKIP_PATTERN = /^SKIP: *(\S.*)$/gm
const RESULT_STATES = ['post', 'notify', 'automerge', 'push', 'reply', 'comment', 'publish']

function readHead(file, max = MAX_LOG_HEAD) {
  let fd
  try {
    fd = openSync(file, 'r')
    const buffer = Buffer.alloc(max)
    const bytes = readSync(fd, buffer, 0, max, 0)
    return buffer.subarray(0, bytes).toString('utf8')
  } catch {
    return ''
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

function compact(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim()
}

function cleanUrl(value) {
  return value.replace(/[).,;]+$/, '')
}

function stripUrls(text) {
  return compact(String(text ?? '').replace(/<https?:\/\/[^>]+>/g, ' ').replace(URL_PATTERN, ' '))
    .replace(/[<>]/g, ' ')
    .replace(/\s+/g, ' ')
    .slice(0, 400)
}

export function workflowIdFromText(text) {
  const value = String(text ?? '')
  const match = value.match(/Workflow ID:\s*([^\s]+)/) ?? value.match(/Workflow started:\s*([^\s]+)/)
  return match?.[1] ?? ''
}

// AWF exits 0 when a workflow routes a failed step to another state, so the
// exit code alone hides an agent step that never did its work.
export function failedAgentSteps(state, agentSteps = []) {
  const states = state?.States
  if (!states || typeof states !== 'object') return []
  return agentSteps.filter((name) => states[name]?.Status === 'failed')
}

// A guard step that finds nothing to do prints `SKIP: reason` and AWF still
// ends as completed. Without the reason, the agent that asked for the work
// searches logs, state files and workflow sources to find it.
function skipReasons(states) {
  const reasons = []
  for (const [step, value] of Object.entries(states)) {
    if (typeof value?.Output !== 'string') continue
    for (const match of value.Output.matchAll(SKIP_PATTERN)) {
      const reason = `${step}: ${compact(match[1]).slice(0, 200)}`
      if (!reasons.includes(reason)) reasons.push(reason)
    }
  }
  return reasons.slice(0, 3)
}

// Without a `notify` step, the last line of the last step says what was done.
// "completed" alone sends the agent to check the result by itself. An agent
// step is left out: its last line is chat, not a result.
function lastStepLine(state, agentSteps) {
  if (state.Status !== 'completed') return ''
  // Without the zone, a shorter fraction of a second sorts first, as it should.
  const ended = ([, value]) => String(value?.CompletedAt ?? '').replace(/(Z|[+-]\d\d:\d\d)$/, '')
  const [name, last] = Object.entries(state.States).sort((a, b) => (ended(a) < ended(b) ? -1 : 1)).at(-1) ?? []
  if (last?.Status !== 'completed' || typeof last.Output !== 'string' || agentSteps.includes(name)) return ''
  return compact(last.Output.trim().split('\n').at(-1)).slice(0, 400)
}

export function summarizeState(state, agentSteps = []) {
  if (!state || typeof state !== 'object' || !state.States || typeof state.States !== 'object') {
    return { loopPasses: null, summary: '', urls: [], skipped: [] }
  }
  const states = state.States
  let loopPasses = null
  for (const value of Object.values(states)) {
    const output = typeof value?.Output === 'string' ? value.Output : ''
    const match = output.match(ITERATIONS_PATTERN)
    if (match) loopPasses = Number(match[1])
  }

  const notify = typeof states.notify?.Output === 'string' ? states.notify.Output : ''
  const skipped = skipReasons(states)
  const summary = stripUrls(notify) || (skipped.length ? '' : lastStepLine(state, agentSteps))
  const urls = []
  for (const key of RESULT_STATES) {
    const output = typeof states[key]?.Output === 'string' ? states[key].Output : ''
    for (const match of output.matchAll(URL_PATTERN)) {
      const url = cleanUrl(match[0])
      if (url && !urls.includes(url)) urls.push(url)
    }
  }
  return { loopPasses, summary, urls: urls.slice(0, 4), skipped }
}

export function awfStatePath(workflowId, storageDir) {
  const dataHome = process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share')
  return join(storageDir || join(dataHome, 'awf', 'states'), `${workflowId}.json`)
}

export function readRunDetails(run, { storageDir } = {}) {
  const workflowId = workflowIdFromText(readHead(run.logPath))
  let state
  if (workflowId) {
    try {
      state = JSON.parse(readFileSync(awfStatePath(workflowId, storageDir), 'utf8'))
    } catch {
      state = undefined
    }
  }
  return { workflowId, ...summarizeState(state, run.agentSteps), failedSteps: failedAgentSteps(state, run.agentSteps) }
}

export function formatRunResult({
  workflow,
  runId,
  status = 'completed',
  failure = '',
  workflowId = '',
  loopPasses = null,
  summary = '',
  urls = [],
  failedSteps = [],
  skipped = [],
  logPath = '',
  parentSessionID = '',
  workerSessionID = '',
}) {
  const ended = failedSteps.length
    ? `ended, but agent step${failedSteps.length === 1 ? '' : 's'} failed: ${failedSteps.join(', ')}`
    : 'completed'
  const lines = [
    status === 'completed'
      ? `AWF workflow ${workflow} (run ${runId}) ${ended}.`
      : `AWF workflow ${workflow} (run ${runId}) failed${failure ? `: ${failure}` : ''}.`,
  ]
  if (failedSteps.length) {
    if (status !== 'completed') lines.push(`Failed agent steps: ${failedSteps.join(', ')}.`)
    lines.push('The work of a failed agent step may be missing or partial. Check the result before relying on it.')
  }
  if (loopPasses !== null && loopPasses !== undefined) lines.push(`Loop passes: ${loopPasses}.`)
  if (skipped.length) {
    lines.push(`Skipped on purpose at step ${skipped.join('; ')}.`)
    lines.push('This is the reason from the workflow itself, no need to look for another one in its logs or files.')
  }
  if (summary) lines.push(`Result: ${summary}`)
  if (urls.length) lines.push(`Posted: ${urls.join(' ')}`)
  // A clean run needs no trail: every extra path is one the agent may read.
  if (status === 'completed' && !failedSteps.length && (summary || skipped.length)) {
    if (runId) lines.push(`Details, only if asked: awf_status run="${runId}".`)
    return lines.join('\n')
  }
  const logs = []
  if (runId) logs.push(`awf_status run="${runId}"`)
  if (workflowId) logs.push(`awf status ${workflowId}`)
  if (logPath) logs.push(`log ${logPath}`)
  if (logs.length) lines.push(`Logs: ${logs.join('; ')}.`)
  if (parentSessionID || workerSessionID) {
    const sessions = [
      ...(parentSessionID ? [`parent ${parentSessionID}`] : []),
      ...(workerSessionID ? [`worker ${workerSessionID}`] : []),
    ]
    lines.push(`Sessions: ${sessions.join(', ')}.`)
  }
  return lines.join('\n')
}
