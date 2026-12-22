#!/usr/bin/env node
// AWF calls this file as `opencode run <prompt> --format json`. In-session
// workflow steps post the prompt to the plugin broker instead of starting a
// second OpenCode conversation. Other subcommands pass through unchanged.
//
// This file is CommonJS on purpose. It is installed as `opencode`, without an
// extension, and Node before 20.19 refuses `import` in such a file. Debian 12
// and Ubuntu 24.04 ship Node 18.

const { spawnSync } = require('node:child_process')
const { accessSync, constants, statSync } = require('node:fs')
const { request } = require('node:http')
const { delimiter, join } = require('node:path')

const argv = process.argv.slice(2)
const broker = process.env.OPENCODE_AWF_BROKER
const token = process.env.OPENCODE_AWF_TOKEN
const sessionID = process.env.OPENCODE_AWF_SESSION || ''

function realOpenCode() {
  const override = process.env.OPENCODE_AWF_REAL_BIN
  if (override) return override
  const ownDir = __dirname
  for (const dir of String(process.env.PATH || '').split(delimiter)) {
    if (!dir || dir === ownDir) continue
    const candidate = join(dir, 'opencode')
    try {
      accessSync(candidate, constants.X_OK)
      if (statSync(candidate).isFile()) return candidate
    } catch {
      // keep looking
    }
  }
  return ''
}

function passthrough() {
  const real = realOpenCode()
  if (!real) {
    process.stderr.write('awf opencode shim: no real opencode binary found\n')
    process.exit(127)
  }
  const child = spawnSync(real, argv, { stdio: 'inherit', env: process.env })
  if (child.error) {
    process.stderr.write(`awf opencode shim: ${child.error.message}\n`)
    process.exit(127)
  }
  if (child.signal) process.kill(process.pid, child.signal)
  process.exit(child.status ?? 1)
}

function promptFromArgs(args) {
  const start = args.indexOf('run')
  if (start < 0) return ''
  const takesValue = new Set(['--format', '--model', '-m', '--session', '-s', '--agent', '--workdir', '-w', '--title'])
  for (let index = start + 1; index < args.length; index++) {
    const arg = args[index]
    if (takesValue.has(arg)) {
      index += 1
      continue
    }
    if (arg.startsWith('-')) {
      if (arg === '--format' || arg === '--model' || arg === '--session' || arg === '--agent') index += 1
      continue
    }
    return arg
  }
  return ''
}

// `fetch` gives up when no response header arrives within 300 seconds, and an
// agent step often runs longer. `http.request` has no such limit: AWF's own
// step timeout and the broker's stepTimeoutMs decide.
function postStep(payload) {
  return new Promise((resolve, reject) => {
    const req = request(
      `${broker}/step`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
      },
      (res) => {
        const chunks = []
        res.on('data', (chunk) => chunks.push(chunk))
        res.on('error', reject)
        res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }))
      },
    )
    req.on('error', reject)
    req.end(payload)
  })
}

async function main() {
  if (argv[0] !== 'run' || !broker || !token) return passthrough()
  const text = promptFromArgs(argv)
  if (!text) {
    process.stderr.write('awf opencode shim: missing prompt\n')
    process.exit(2)
  }
  let response
  try {
    response = await postStep(JSON.stringify({ token, text }))
  } catch (error) {
    process.stderr.write(`awf opencode shim: ${error?.message ?? String(error)}\n`)
    process.exit(1)
  }
  let body
  try {
    body = JSON.parse(response.text)
  } catch {
    body = { ok: false, error: `broker answered HTTP ${response.status}` }
  }
  if (response.status !== 200 || !body?.ok) {
    process.stderr.write(`awf opencode shim: ${body?.error ?? `broker answered HTTP ${response.status}`}\n`)
    process.exit(1)
  }
  process.stdout.write(`${JSON.stringify({ type: 'step_start', sessionID, part: { type: 'step-start' } })}\n`)
  if (typeof body.text === 'string' && body.text.length > 0) {
    process.stdout.write(`${JSON.stringify({ type: 'text', part: { text: body.text } })}\n`)
  }
  process.stdout.write(
    `${JSON.stringify({
      type: 'step_finish',
      sessionID,
      part: { type: 'step-finish', tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 0 },
    })}\n`,
  )
}

main().catch((error) => {
  process.stderr.write(`awf opencode shim: ${error?.message ?? String(error)}\n`)
  process.exit(1)
})
