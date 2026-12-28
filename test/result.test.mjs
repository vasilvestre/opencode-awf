import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { failedAgentSteps, formatRunResult, readRunDetails, summarizeState, workflowIdFromText } from '../lib/result.js'

test('reads the workflow execution id from an AWF run log', () => {
  assert.equal(workflowIdFromText('Workflow started: abc123\nWorkflow ID: 5c67dc51-9958-49f2-b741-57caa1f6126c\n'), '5c67dc51-9958-49f2-b741-57caa1f6126c')
  assert.equal(workflowIdFromText('Workflow started: abc123\n'), 'abc123')
  assert.equal(workflowIdFromText('no id here'), '')
})

test('summarizes loop passes, result text and posted URLs from AWF state', () => {
  const state = {
    States: {
      rework: { Output: 'completed 3 iterations\n' },
      notify: {
        Output: 'Correction poussée sur owner/repo#33 : abc Title\n<https://github.com/owner/repo/pull/33>\n',
      },
      post: { Output: 'https://github.com/owner/repo/pull/33#issuecomment-123\n' },
    },
  }
  const details = summarizeState(state)
  assert.equal(details.loopPasses, 3)
  assert.equal(details.summary, 'Correction poussée sur owner/repo#33 : abc Title')
  assert.deepEqual(details.urls, [
    'https://github.com/owner/repo/pull/33#issuecomment-123',
    'https://github.com/owner/repo/pull/33',
  ])
  assert.deepEqual(summarizeState(undefined), { loopPasses: null, summary: '', urls: [], skipped: [] })
})

test('readRunDetails joins the log workflow id to its AWF state file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'awf-result-'))
  const log = join(dir, 'run.log')
  const id = '5c67dc51-9958-49f2-b741-57caa1f6126c'
  writeFileSync(log, `Workflow ID: ${id}\n`)
  writeFileSync(
    join(dir, `${id}.json`),
    JSON.stringify({
      States: {
        notify: { Output: 'Review postée sur owner/repo#9\n<https://github.com/owner/repo/pull/9>\n' },
      },
    }),
  )
  const details = readRunDetails({ logPath: log }, { storageDir: dir })
  assert.equal(details.workflowId, id)
  assert.equal(details.summary, 'Review postée sur owner/repo#9')
  assert.deepEqual(details.urls, ['https://github.com/owner/repo/pull/9'])
})

test('a clean result keeps the outcome and leaves the logs out', () => {
  const text = formatRunResult({
    workflow: 'review-pr',
    runId: 'run-1',
    status: 'completed',
    workflowId: 'wf-1',
    loopPasses: 2,
    summary: 'Review postée sur owner/repo#9',
    urls: ['https://github.com/owner/repo/pull/9'],
    logPath: '/tmp/run.log',
    parentSessionID: 'ses_parent',
    workerSessionID: 'ses_worker',
  })
  assert.match(text, /AWF workflow review-pr \(run run-1\) completed\./)
  assert.match(text, /Loop passes: 2\./)
  assert.match(text, /Result: Review postée sur owner\/repo#9/)
  assert.match(text, /Posted: https:\/\/github.com\/owner\/repo\/pull\/9/)
  assert.match(text, /awf_status run="run-1"/)
  assert.doesNotMatch(text, /run\.log|wf-1|ses_/)
  const silent = formatRunResult({ workflow: 'w', runId: 'run-1', workflowId: 'wf-1', logPath: '/tmp/run.log', workerSessionID: 'ses_worker' })
  assert.match(silent, /awf_status run="run-1"; awf status wf-1; log \/tmp\/run\.log/, 'a run that says nothing keeps its trail')
  assert.match(silent, /Sessions: worker ses_worker\./)
})

test('formats a failed worker result', () => {
  const text = formatRunResult({ workflow: 'fix-issue', runId: 'run-2', status: 'failed', failure: 'exit 1' })
  assert.match(text, /AWF workflow fix-issue \(run run-2\) failed: exit 1\./)
})

test('a completed workflow names the agent steps that failed', () => {
  const state = { States: { work: { Status: 'failed' }, tests: { Status: 'failed' }, review: { Status: 'completed' } } }
  const failedSteps = failedAgentSteps(state, ['work', 'review', 'never_ran'])
  assert.deepEqual(failedSteps, ['work'], 'a failed shell step is ordinary routing')
  const text = formatRunResult({ workflow: 'bench-task', runId: 'r', status: 'completed', failedSteps })
  assert.match(text, /ended, but agent step failed: work\./)
  assert.doesNotMatch(text, /completed/)
  const failed = formatRunResult({ workflow: 'bench-task', runId: 'r', status: 'failed', failure: 'exit 3', failedSteps })
  assert.match(failed, /failed: exit 3\.\nFailed agent steps: work\./)
  assert.deepEqual(failedAgentSteps(undefined, ['work']), [])
})

test('a skipped run gives the reason of the workflow', () => {
  const details = summarizeState({
    States: {
      guard: { Output: 'SKIP: already a single commit\n' },
      other: { Output: 'the text SKIP: inside a line is not a reason\nSKIP' },
      notify: { Output: 'nothing pushed\n' },
    },
  })
  assert.deepEqual(details.skipped, ['guard: already a single commit'])
  const text = formatRunResult({ workflow: 'squash-pr', runId: 'r', ...details })
  assert.match(text, /Skipped on purpose at step guard: already a single commit\./)
  assert.match(text, /Result: nothing pushed/)
  const failed = formatRunResult({ workflow: 'squash-pr', runId: 'r', status: 'failed', failure: 'exit 1', logPath: '/tmp/r.log' })
  assert.match(failed, /log \/tmp\/r\.log/, 'a failure keeps its trail')
})

test('without a notify step, the last line of the last step is the result', () => {
  const step = (CompletedAt, Output, Status = 'completed') => ({ Status, Output, CompletedAt: `2026-12-27T23:36:${CompletedAt}Z` })
  const run = (States, Status = 'completed') => ({ Status, States })
  // Named so that neither the order of the keys nor the raw text of the dates gives the answer.
  const states = { a: step('50.71', 'log\nsquashed and pushed 4ae0228 to feat/x\n'), b: step('50.7', '4 commits to squash\n') }

  assert.equal(summarizeState(run(states)).summary, 'squashed and pushed 4ae0228 to feat/x')
  assert.equal(formatRunResult({ workflow: 'squash-pr', runId: 'r', logPath: '/tmp/r.log', ...summarizeState(run(states)) }), [
    'AWF workflow squash-pr (run r) completed.',
    'Result: squashed and pushed 4ae0228 to feat/x',
    'Details, only if asked: awf_status run="r".',
  ].join('\n'))

  assert.equal(summarizeState(run(states, 'failed')).summary, '', 'a failed run has no result')
  assert.equal(summarizeState(run(states), ['a']).summary, '', 'an agent step is not quoted')
  assert.equal(summarizeState(run({ ...states, c: step('51', 'half done', 'failed') })).summary, '', 'nor a failed step')
  assert.equal(summarizeState(run({ ...states, c: step('51', '') })).summary, '', 'nor the step before a silent one')
  assert.equal(summarizeState(run({ ...states, notify: step('40', 'Review posted') })).summary, 'Review posted', 'notify wins')
  assert.equal(summarizeState(run({})).summary, '')
})
