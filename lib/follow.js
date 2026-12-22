import { statSync } from 'node:fs'
import { tailLog } from './run.js'

export const MAX_FOLLOW_MS = 15000
const POLL_MS = 250

export function clampWaitMs(value) {
  const ms = Number(value)
  if (!Number.isFinite(ms) || ms <= 0) return 0
  return Math.min(Math.round(ms), MAX_FOLLOW_MS)
}

export function pickRun(list, wanted = '') {
  if (!list.length) return null
  if (!wanted) return list.find((run) => run.status === 'running') ?? list[0]
  return list.find((run) => run.id === wanted || run.id.startsWith(wanted)) ?? null
}

export function formatRun(run, lines) {
  const workers = Array.isArray(run.workerSessionIDs) && run.workerSessionIDs.length
    ? run.workerSessionIDs
    : run.workerSessionID
      ? [run.workerSessionID]
      : []
  const out = [
    `${run.id} ${run.workflow} ${run.status}${run.exitCode === null || run.exitCode === undefined ? '' : ` (exit ${run.exitCode})`}`,
    `  started ${run.startedAt}${run.endedAt ? `, ended ${run.endedAt}` : ''}`,
    ...(workers.length ? [`  worker${workers.length === 1 ? '' : 's'} ${workers.join(', ')}`] : []),
    ...(run.failedSteps?.length ? [`  failed agent steps ${run.failedSteps.join(', ')}`] : []),
    `  log ${run.logPath}`,
  ]
  if (lines !== undefined) {
    const tail = tailLog(run.logPath, lines)
    if (tail) out.push('', tail)
  }
  return out.join('\n')
}

function logSize(file) {
  try {
    return statSync(file).size
  } catch {
    return 0
  }
}

// Wait for new log bytes or a status change. The wait is capped so a queued
// agent step still runs once the caller's turn ends.
export async function followRun({
  listRuns,
  run = '',
  waitMs = 0,
  lines = 20,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}) {
  const wanted = typeof run === 'string' ? run : ''
  const list = listRuns(10)
  if (!list.length) return 'No AWF workflow has been started by this plugin yet.'
  let selected = pickRun(list, wanted)
  if (!selected) return `No run matches "${wanted}".`

  const wait = clampWaitMs(waitMs)
  const startSize = logSize(selected.logPath)
  const startStatus = selected.status
  let waited = 0
  let changed = false
  while (wait > 0 && selected.status === 'running' && waited < wait) {
    const slice = Math.min(POLL_MS, wait - waited)
    await sleep(slice)
    waited += slice
    selected = pickRun(listRuns(10), selected.id) ?? selected
    if (selected.status !== startStatus || logSize(selected.logPath) !== startSize) {
      changed = true
      break
    }
  }

  const out = [formatRun(selected, Number.isInteger(lines) && lines > 0 ? Math.min(lines, 500) : 20)]
  if (changed) out.push('', `changed after ${waited} ms`)
  else if (wait > 0 && selected.status === 'running') out.push('', `no new output in ${waited} ms`)
  return out.join('\n')
}
