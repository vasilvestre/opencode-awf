import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { classifyCommand, createGapTracker, gapsFile, suggestedWorkflow, summarizeGaps } from '../lib/gaps.js'

test('classifies workflow-like commands', () => {
  assert.deepEqual(classifyCommand('gh pr view 12 --repo o/r'), { signature: 'github:pr-read', workflows: ['review-pr'] })
  assert.deepEqual(classifyCommand('gh pr checks 12'), { signature: 'github:ci-read', workflows: ['fix-ci'] })
  assert.deepEqual(classifyCommand('gh pr comment 12 -b hi'), { signature: 'github:pr-reply', workflows: ['reply-pr'] })
  assert.deepEqual(classifyCommand('gh issue view 7'), { signature: 'github:issue-read', workflows: ['fix-issue'] })
  assert.deepEqual(classifyCommand('git rebase main'), { signature: 'git:rebase', workflows: ['rebase-pr'] })
  assert.deepEqual(classifyCommand('gh pr create --title x'), { signature: 'github:pr-create', workflows: [] })
  assert.equal(classifyCommand('npm test'), null)
  assert.equal(classifyCommand(''), null)
})

test('suggests a workflow name for uncovered signatures', () => {
  assert.equal(suggestedWorkflow('github:pr-create'), 'create-pr')
  assert.equal(suggestedWorkflow('github:pr-merge'), 'merge-pr')
})

test('records a session that did manual work and forgot awf_run', () => {
  const dir = mkdtempSync(join(tmpdir(), 'awf-gaps-'))
  const tracker = createGapTracker({ dataDir: dir })
  tracker.observe({ sessionID: 's1', tool: 'bash', input: { command: 'gh pr view 1 --repo o/r' } })
  tracker.observe({ sessionID: 's1', tool: 'bash', input: { command: 'gh pr create --title x' } })
  const record = tracker.consumeIdle('s1')
  assert.deepEqual(record.matched, ['review-pr'])
  assert.deepEqual(record.uncovered, ['github:pr-create'])
  assert.equal(tracker.consumeIdle('s1'), null)
  assert.match(readFileSync(gapsFile(dir), 'utf8'), /github:pr-create/)
})

test('a session that ran a workflow records nothing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'awf-gaps-'))
  const tracker = createGapTracker({ dataDir: dir })
  tracker.observe({ sessionID: 's1', tool: 'bash', input: { command: 'gh pr view 1' } })
  tracker.observe({ sessionID: 's1', tool: 'awf_run' })
  assert.equal(tracker.consumeIdle('s1'), null)
})

test('ignores calls while a workflow is active', () => {
  const dir = mkdtempSync(join(tmpdir(), 'awf-gaps-'))
  let active = true
  const tracker = createGapTracker({ dataDir: dir, isWorkflowActive: () => active })
  tracker.observe({ sessionID: 's1', tool: 'bash', input: { command: 'gh pr view 1' } })
  assert.equal(tracker.consumeIdle('s1'), null)
  active = false
  assert.equal(tracker.consumeIdle('s1'), null)
})

test('summarizes records into proposals', () => {
  const dir = mkdtempSync(join(tmpdir(), 'awf-gaps-'))
  const tracker = createGapTracker({ dataDir: dir })
  tracker.observe({ sessionID: 's1', tool: 'bash', input: { command: 'gh pr view 1' } })
  tracker.observe({ sessionID: 's1', tool: 'bash', input: { command: 'gh pr create --title x' } })
  tracker.consumeIdle('s1')
  tracker.observe({ sessionID: 's2', tool: 'bash', input: { command: 'gh pr create --title y' } })
  tracker.consumeIdle('s2')
  const summary = summarizeGaps(dir)
  assert.equal(summary.total, 2)
  assert.deepEqual(summary.uncovered, [{ signature: 'github:pr-create', sessions: 2, suggested: 'create-pr' }])
  assert.deepEqual(summary.missed, [{ workflow: 'review-pr', sessions: 1 }])
})
