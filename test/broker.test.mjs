import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createBroker } from '../lib/broker.js'

function fakeCtx(prompts, contexts) {
  let call = 0
  return {
    session: {
      async prompt(input) {
        prompts.push(input)
        return { id: 'msg_1', sessionID: input.sessionID }
      },
      async context() {
        return contexts[call++] ?? contexts.at(-1)
      },
    },
  }
}

test('broker queues a prompt and waits for the assistant text', async () => {
  const prompts = []
  const messages = [
    { id: 'user', type: 'user', content: [{ type: 'text', text: 'x' }] },
    { id: 'msg_1', type: 'user', content: [{ type: 'text', text: 'workflow prompt' }] },
    { id: 'msg_2', type: 'assistant', content: [{ type: 'text', text: 'answer' }], finish: 'stop', time: { completed: 2 } },
  ]
  const broker = createBroker({ ctx: fakeCtx(prompts, [{ data: messages }]), stepTimeoutMs: 5000 })
  const url = await broker.listen()
  broker.register('tok', { sessionID: 's1', runID: 'r1', workflow: 'review-pr' })
  const response = await fetch(`${url}/step`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: 'tok', text: 'workflow prompt' }),
  })
  assert.deepEqual(await response.json(), { ok: true, text: 'answer' })
  assert.equal(prompts.length, 1)
  assert.equal(prompts[0].delivery, 'queue')
  assert.equal(prompts[0].sessionID, 's1')
  await broker.close()
})

test('broker asks the run for a fresh step session when configured', async () => {
  const prompts = []
  const messages = [
    { id: 'user', type: 'user', content: [{ type: 'text', text: 'x' }] },
    { id: 'msg_1', type: 'user', content: [{ type: 'text', text: 'step prompt' }] },
    { id: 'msg_2', type: 'assistant', content: [{ type: 'text', text: 'step answer' }], finish: 'stop', time: { completed: 2 } },
  ]
  const broker = createBroker({ ctx: fakeCtx(prompts, [{ data: messages }]), stepTimeoutMs: 5000 })
  const url = await broker.listen()
  let calls = 0
  broker.register('tok', {
    sessionID: 'ses_initial',
    runID: 'r1',
    workflow: 'review-pr',
    sessionForStep: async () => `ses_step_${++calls}`,
  })
  const response = await fetch(`${url}/step`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: 'tok', text: 'step prompt' }),
  })
  assert.deepEqual(await response.json(), { ok: true, text: 'step answer' })
  assert.equal(calls, 1)
  assert.equal(prompts[0].sessionID, 'ses_step_1')
  await broker.close()
})

test('broker sends headers at once and keeps a slow step alive', async () => {
  const pending = [{ id: 'msg_1', type: 'user', content: [{ type: 'text', text: 'slow' }] }]
  const done = [
    ...pending,
    { id: 'msg_2', type: 'assistant', content: [{ type: 'text', text: 'late answer' }], finish: 'stop', time: { completed: 2 } },
  ]
  const broker = createBroker({
    ctx: fakeCtx([], [{ data: pending }, { data: done }]),
    stepTimeoutMs: 5000,
    keepAliveMs: 50,
  })
  const url = await broker.listen()
  broker.register('tok', { sessionID: 's1', runID: 'r1', workflow: 'review-pr' })
  const startedAt = Date.now()
  const response = await fetch(`${url}/step`, { method: 'POST', body: JSON.stringify({ token: 'tok', text: 'slow' }) })
  assert.ok(Date.now() - startedAt < 400, 'headers must not wait for the step')
  const body = await response.text()
  assert.match(body, /^ +\{/)
  assert.deepEqual(JSON.parse(body), { ok: true, text: 'late answer' })
  await broker.close()
})

test('broker rejects an unknown token', async () => {
  const broker = createBroker({ ctx: fakeCtx([], [[]]), stepTimeoutMs: 1000 })
  const url = await broker.listen()
  const response = await fetch(`${url}/step`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: 'nope', text: 'hi' }),
  })
  assert.equal(response.status, 403)
  await broker.close()
})

test('the opencode shim posts the prompt to the broker and emits NDJSON', async () => {
  const seen = []
  const http = await import('node:http')
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => (body += chunk))
    req.on('end', () => {
      seen.push(JSON.parse(body))
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, text: 'shimmed answer' }))
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${server.address().port}`
  const dir = mkdtempSync(join(tmpdir(), 'awf-shimtest-'))
  const fakeOpenCode = join(dir, 'opencode-real')
  writeFileSync(fakeOpenCode, '#!/bin/sh\necho passthrough "$@"\n')
  chmodSync(fakeOpenCode, 0o755)
  const shim = new URL('../shim/opencode.cjs', import.meta.url).pathname
  const child = spawn(process.execPath, [shim, 'run', 'the prompt', '--format', 'json'], {
    env: {
      ...process.env,
      OPENCODE_AWF_BROKER: url,
      OPENCODE_AWF_TOKEN: 'tok',
      OPENCODE_AWF_SESSION: 'ses_1',
      OPENCODE_AWF_REAL_BIN: fakeOpenCode,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (chunk) => (stdout += chunk))
  child.stderr.on('data', (chunk) => (stderr += chunk))
  const code = await new Promise((resolve) => child.on('exit', resolve))
  assert.equal(code, 0, stderr)
  assert.deepEqual(seen, [{ token: 'tok', text: 'the prompt' }])
  const events = stdout.trim().split('\n').map((line) => JSON.parse(line))
  assert.equal(events[0].type, 'step_start')
  assert.equal(events[0].sessionID, 'ses_1')
  assert.deepEqual(events[1], { type: 'text', part: { text: 'shimmed answer' } })
  assert.equal(events.at(-1).type, 'step_finish')
  await new Promise((resolve) => server.close(resolve))
})

test('broker interrupts the worker when it stops waiting for the step', async () => {
  const working = [{ id: 'msg_1', type: 'user', content: [{ type: 'text', text: 'x' }] }]
  const interrupted = []
  const ctx = fakeCtx([], [{ data: working }])
  ctx.session.interrupt = async ({ sessionID }) => interrupted.push(sessionID)
  const broker = createBroker({ ctx, stepTimeoutMs: 100 })
  const url = await broker.listen()
  broker.register('tok', { sessionID: 's1', runID: 'r1', workflow: 'review-pr' })
  const post = (signal) =>
    fetch(`${url}/step`, { method: 'POST', body: JSON.stringify({ token: 'tok', text: 'x' }), signal })

  const timedOut = await (await post()).json()
  assert.equal(timedOut.ok, false)
  assert.deepEqual(interrupted, ['s1'], 'after a timeout')

  const controller = new AbortController()
  const response = await post(controller.signal)
  controller.abort()
  await response.text().catch(() => {})
  const deadline = Date.now() + 3000
  while (interrupted.length < 2 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20))
  assert.deepEqual(interrupted, ['s1', 's1'], 'after AWF closed the request')
  await broker.close()
})
