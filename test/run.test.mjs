import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createRunManager, prepareInputs, resolveExecutable, tailLog } from '../lib/run.js'
import { ensureShim } from '../lib/shim.js'

const workflow = {
  name: 'fix-issue',
  path: '/tmp/fix-issue.yaml',
  inputs: [
    { name: 'repo', type: 'string', required: true },
    { name: 'issue', type: 'string', required: true },
    { name: 'ticket', type: 'string', required: false },
    { name: 'self_review', type: 'string', required: false },
    { name: 'provider', type: 'string', required: false, default: 'opencode' },
  ],
}

test('prepareInputs fills the fix-issue defaults and maps tracker keys', async () => {
  const inputs = await prepareInputs(workflow, { repo: 'o/r', issue: 'ABC-12' })
  assert.deepEqual(inputs, {
    repo: 'o/r',
    issue: 'ABC-12',
    ticket: 'ABC-12',
    self_review: 'on',
    provider: 'opencode',
  })
})

test('prepareInputs rejects unknown inputs, providers and missing required inputs', async () => {
  await assert.rejects(() => prepareInputs(workflow, { repo: 'o/r', issue: '1', nope: 'x' }), /unknown input "nope"/)
  await assert.rejects(() => prepareInputs(workflow, { repo: 'o/r', issue: '1', provider: 'claude' }), /only support provider=opencode/)
  await assert.rejects(() => prepareInputs(workflow, { issue: '1' }), /missing required input for fix-issue: repo/)
})

test('resolveExecutable finds an executable on PATH', () => {
  const dir = mkdtempSync(join(tmpdir(), 'awf-bin-'))
  writeFileSync(join(dir, 'tool'), '#!/bin/sh\n')
  chmodSync(join(dir, 'tool'), 0o755)
  assert.equal(resolveExecutable('tool', dir), join(dir, 'tool'))
  assert.equal(resolveExecutable('tool', dir, [dir]), '')
  assert.equal(resolveExecutable('missing', dir), '')
})

test('ensureShim writes an executable copy and tailLog reads the end', () => {
  const dir = mkdtempSync(join(tmpdir(), 'awf-shim-'))
  const target = ensureShim(join(dir, 'bin'))
  assert.equal(target, join(dir, 'bin', 'opencode'))
  assert.match(ensureShim(join(dir, 'bin')), /opencode$/)
  const log = join(dir, 'run.log')
  writeFileSync(log, Array.from({ length: 50 }, (_, index) => `line ${index}`).join('\n'))
  assert.equal(tailLog(log, 2), 'line 48\nline 49')
})

test('a workflow run spawns awf with the shim environment and records status', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'awf-run-'))
  const awf = join(dir, 'awf')
  writeFileSync(
    awf,
    '#!/bin/sh\nprintf "%s\\n" "$@" > "$CAPTURE"\nprintf "%s\\n" "$PATH" >> "$CAPTURE"\nprintf "%s\\n" "$OPENCODE_AWF_TOKEN" >> "$CAPTURE"\n',
  )
  chmodSync(awf, 0o755)
  const capture = join(dir, 'capture.txt')
  process.env.CAPTURE = capture
  const config = {
    awfBin: awf,
    dataDir: join(dir, 'data'),
    shimDir: join(dir, 'shim'),
    stateDir: join(dir, 'state'),
    opencodeBin: '/bin/true',
    sessionSteps: true,
  }
  const tokens = []
  const broker = { url: 'http://127.0.0.1:9', register: (token) => tokens.push(token), unregister: () => {} }
  const manager = createRunManager({ ctx: {}, config, broker })
  const started = await manager.start({
    workflow,
    inputs: { repo: 'o/r', issue: '1' },
    sessionID: 's1',
  })
  assert.equal(started.status, 'running')
  await new Promise((resolve) => setTimeout(resolve, 300))
  const run = manager.recentRuns(1)[0]
  assert.equal(run.status, 'completed')
  assert.equal(tokens.length, 1)
  assert.equal(manager.isWorkflowActive('s1'), false)
  const args = await import('node:fs').then((fs) => fs.readFileSync(capture, 'utf8'))
  assert.match(args, new RegExp(`--input\\nrepo=o/r`, 'm'))
  assert.match(args, /--input\nself_review=on/)
  assert.match(args, /shim/)
  assert.match(args, new RegExp(tokens[0]))
})

test('a workflow run launches an AWF worker session and notifies the parent', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'awf-worker-'))
  const awf = join(dir, 'awf')
  writeFileSync(
    awf,
    '#!/bin/sh\nprintf "%s\\n" "$@" > "$AWF_WORKER_CAPTURE"\nprintf "session=%s\\n" "$OPENCODE_AWF_SESSION" >> "$AWF_WORKER_CAPTURE"\n',
  )
  chmodSync(awf, 0o755)
  const capture = join(dir, 'capture.txt')
  process.env.AWF_WORKER_CAPTURE = capture
  try {
    const created = []
    const synthetics = []
    const metas = []
    const ctx = {
      session: {
        get: async ({ sessionID }) => ({ id: sessionID, model: { providerID: 'p', id: 'm' } }),
        create: async (input) => {
          created.push(input)
          return { id: 'ses_worker' }
        },
        synthetic: async (input) => {
          synthetics.push(input)
          return { id: 'syn_1' }
        },
      },
    }
    const config = {
      awfBin: awf,
      dataDir: join(dir, 'data'),
      shimDir: join(dir, 'shim'),
      stateDir: join(dir, 'state'),
      opencodeBin: '/bin/true',
    }
    const broker = {
      url: 'http://127.0.0.1:9',
      register: (_token, meta) => metas.push(meta),
      unregister: () => {},
    }
    const manager = createRunManager({ ctx, config, broker })
    await manager.start({ workflow, inputs: { repo: 'o/r', issue: '1' }, sessionID: 's1' })
    const deadline = Date.now() + 5000
    while (manager.recentRuns(1)[0]?.status === 'running' && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    while (!synthetics.length && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    assert.deepEqual(created, [
      {
        title: 'AWF fix-issue',
        agent: 'awf-worker',
        model: { providerID: 'p', id: 'm' },
        metadata: { source: 'awf', workflow: 'fix-issue', parentSessionID: 's1' },
      },
    ])
    assert.equal(metas[0].sessionID, 'ses_worker')
    const run = manager.recentRuns(1)[0]
    assert.equal(run.status, 'completed')
    assert.equal(run.workerSessionID, 'ses_worker')
    assert.equal(manager.isWorkflowActive('s1'), false)
    assert.equal(manager.isWorkflowActive('ses_worker'), false)
    assert.match(readFileSync(capture, 'utf8'), /session=ses_worker/)
    assert.equal(synthetics.length, 1)
    assert.equal(synthetics[0].sessionID, 's1')
    assert.match(synthetics[0].text, /background-result kind="subagent" sessionID="ses_worker" state="completed"/)
    assert.equal(synthetics[0].metadata.workerSessionID, 'ses_worker')
  } finally {
    delete process.env.AWF_WORKER_CAPTURE
  }
})
