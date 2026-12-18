import assert from 'node:assert/strict'
import { appendFileSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { clampWaitMs, followRun, pickRun } from '../lib/follow.js'

test('pickRun prefers a running run then the latest, and matches prefixes', () => {
  const runs = [
    { id: 'run_b', status: 'completed' },
    { id: 'run_a', status: 'running' },
  ]
  assert.equal(pickRun(runs).id, 'run_a')
  assert.equal(pickRun([{ id: 'run_1', status: 'completed' }]).id, 'run_1')
  assert.equal(pickRun(runs, 'run_b').id, 'run_b')
  assert.equal(pickRun([{ id: 'abc123', status: 'completed' }], 'abc').id, 'abc123')
  assert.equal(pickRun(runs, 'missing'), null)
})

test('clampWaitMs caps the wait', () => {
  assert.equal(clampWaitMs(0), 0)
  assert.equal(clampWaitMs(-5), 0)
  assert.equal(clampWaitMs('abc'), 0)
  assert.equal(clampWaitMs(500), 500)
  assert.equal(clampWaitMs(999999), 15000)
})

test('followRun returns early when the run log grows or the status changes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'awf-follow-'))
  const logPath = join(dir, 'run.log')
  writeFileSync(logPath, 'first\n')
  let run = {
    id: 'run_1',
    workflow: 'demo',
    status: 'running',
    exitCode: null,
    startedAt: 'now',
    endedAt: null,
    logPath,
  }
  let sleeps = 0
  const out = await followRun({
    listRuns: () => [run],
    waitMs: 5000,
    sleep: async () => {
      sleeps += 1
      appendFileSync(logPath, 'second\n')
      run = { ...run, status: 'completed', exitCode: 0, endedAt: 'later' }
    },
  })
  assert.equal(sleeps, 1)
  assert.match(out, /run_1 demo completed \(exit 0\)/)
  assert.match(out, /changed after 250 ms/)
  assert.match(out, /second/)
})

test('followRun reports no change after the wait and does not sleep on a finished run', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'awf-follow-'))
  const logPath = join(dir, 'run.log')
  writeFileSync(logPath, 'log\n')
  const running = {
    id: 'run_2',
    workflow: 'demo',
    status: 'running',
    exitCode: null,
    startedAt: 'now',
    endedAt: null,
    logPath,
  }
  let calls = 0
  const out = await followRun({
    listRuns: () => [running],
    waitMs: 300,
    sleep: async () => {
      calls += 1
    },
  })
  assert.equal(calls, 2)
  assert.match(out, /no new output in 300 ms/)

  const done = { ...running, status: 'completed' }
  const quick = await followRun({
    listRuns: () => [done],
    waitMs: 5000,
    sleep: async () => assert.fail('must not sleep'),
  })
  assert.match(quick, /run_2 demo completed/)
})
