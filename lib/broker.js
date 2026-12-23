import { createServer } from 'node:http'
import { collectStepResult, messagesFromContext } from './delivery.js'

const MAX_BODY = 4 * 1024 * 1024
const POLL_MS = 500
// JSON allows leading spaces, so a space keeps the response alive without
// changing its body.
const KEEPALIVE_MS = 30_000
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY) {
        reject(new Error('request body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

function inboxID(value) {
  return value?.id ?? value?.data?.id
}

export async function waitForStep(ctx, { sessionID, promptId, stepTimeoutMs, signal }) {
  const deadline = Date.now() + stepTimeoutMs
  for (;;) {
    if (signal?.aborted) throw new Error('workflow step cancelled')
    const result = await ctx.session.context({ sessionID })
    const step = collectStepResult(messagesFromContext(result), promptId)
    if (step.done) {
      if (step.error) throw new Error(step.error)
      return step.text
    }
    if (Date.now() > deadline) throw new Error('timed out waiting for the queued workflow step')
    await sleep(POLL_MS)
  }
}

// A loopback-only endpoint the opencode shim calls with each AWF agent prompt.
// The prompt is queued into the AWF worker session for the run, so the model
// answers it there while the parent conversation waits.
export function createBroker({ ctx, log = () => {}, stepTimeoutMs = 1_800_000, keepAliveMs = KEEPALIVE_MS }) {
  const tokens = new Map()
  let server
  let url = ''

  async function deliver(meta, text, signal) {
    const sessionID =
      typeof meta.sessionForStep === 'function' ? await meta.sessionForStep() : meta.sessionID
    const queued = await ctx.session.prompt({
      sessionID,
      text,
      delivery: 'queue',
      metadata: { source: 'awf', runId: meta.runID, workflow: meta.workflow },
    })
    const promptId = inboxID(queued)
    if (!promptId) throw new Error('OpenCode did not return an inbox id for the queued prompt')
    try {
      const reply = await waitForStep(ctx, { sessionID, promptId, stepTimeoutMs, signal })
      return { text: reply, sessionID }
    } catch (error) {
      // AWF and the parent move on now. A worker left running would edit the
      // same files as they do. On an idle session this does nothing.
      await stopWorker(sessionID)
      throw error
    }
  }

  async function stopWorker(sessionID) {
    if (typeof ctx.session.interrupt !== 'function') return
    try {
      await ctx.session.interrupt({ sessionID })
    } catch {
      log('step', { sessionID, status: 'interrupt_failed' })
    }
  }

  async function handle(req, res) {
    const reply = (status, body) => {
      if (res.writableEnded) return
      if (!res.headersSent) res.writeHead(status, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    if (req.method !== 'POST' || req.url !== '/step') return reply(404, { ok: false, error: 'not found' })
    let body
    try {
      body = JSON.parse(await readBody(req))
    } catch (error) {
      return reply(400, { ok: false, error: error?.message ?? 'bad request' })
    }
    const meta = tokens.get(body?.token)
    if (!meta) return reply(403, { ok: false, error: 'unknown workflow token' })
    if (typeof body?.text !== 'string' || body.text.trim() === '') {
      return reply(400, { ok: false, error: 'empty prompt' })
    }
    const controller = new AbortController()
    res.on('close', () => {
      if (!res.writableEnded) controller.abort()
    })
    // A step can run for many minutes. Send the headers now and a space at an
    // interval, so no client or runtime drops the connection as idle.
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.flushHeaders?.()
    const keepAlive = setInterval(() => {
      if (!res.writableEnded) res.write(' ')
    }, keepAliveMs)
    keepAlive.unref?.()
    try {
      const delivered = await deliver(meta, body.text, controller.signal)
      log('step', { runID: meta.runID, sessionID: delivered.sessionID, status: 'completed', chars: delivered.text.length })
      reply(200, { ok: true, text: delivered.text })
    } catch (error) {
      log('step', { runID: meta.runID, sessionID: meta.sessionID, status: 'failed' })
      reply(200, { ok: false, error: error?.message ?? String(error) })
    } finally {
      clearInterval(keepAlive)
    }
  }

  async function listen() {
    server = createServer(handle)
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })
    url = `http://127.0.0.1:${server.address().port}`
    return url
  }

  return {
    listen,
    get url() {
      return url
    },
    register(token, meta) {
      tokens.set(token, meta)
    },
    unregister(token) {
      tokens.delete(token)
    },
    async close() {
      if (!server) return
      await new Promise((resolve) => server.close(resolve))
    },
  }
}
