import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { ensureShim } from '../lib/shim.js'

function run(command, args, env) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => (stdout += chunk))
    child.stderr.on('data', (chunk) => (stderr += chunk))
    child.on('exit', (code) => resolve({ code, stdout, stderr }))
  })
}

async function serve(handler) {
  const server = createServer(handler)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) }
}

// Node 18 has no module syntax detection. Turning it off makes a newer Node
// read the extensionless file the same way.
test('the installed shim runs on a Node without module syntax detection', async () => {
  const shim = ensureShim(mkdtempSync(join(tmpdir(), 'awf-shim-')))
  const server = await serve((req, res) => {
    req.resume()
    res.end(JSON.stringify({ ok: true, text: 'done' }))
  })
  const flag = process.allowedNodeEnvironmentFlags.has('--no-experimental-detect-module')
    ? ['--no-experimental-detect-module']
    : []
  const result = await run(process.execPath, [...flag, shim, 'run', 'hi', '--format', 'json'], {
    OPENCODE_AWF_BROKER: server.url,
    OPENCODE_AWF_TOKEN: 'tok',
  })
  await server.close()
  assert.equal(result.code, 0, result.stderr)
  assert.match(result.stdout, /"text":"done"/)
})

// The 300 second limit of fetch cannot be waited for in a unit test.
test('the shim does not use fetch, which drops a step after 300 seconds', () => {
  const source = readFileSync(new URL('../shim/opencode.cjs', import.meta.url), 'utf8')
  assert.doesNotMatch(source, /\bfetch\(/)
})

test('the shim fails and prints the broker error when a step fails', async () => {
  const shim = ensureShim(mkdtempSync(join(tmpdir(), 'awf-shim-')))
  const server = await serve((req, res) => {
    req.resume()
    res.end(`  ${JSON.stringify({ ok: false, error: 'model refused' })}`)
  })
  const result = await run(process.execPath, [shim, 'run', 'hi'], {
    OPENCODE_AWF_BROKER: server.url,
    OPENCODE_AWF_TOKEN: 'tok',
  })
  await server.close()
  assert.equal(result.code, 1)
  assert.match(result.stderr, /model refused/)
})
