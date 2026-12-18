#!/usr/bin/env node
// AWF calls this file as `opencode run <prompt> --format json`. In-session
// workflow steps post the prompt to the plugin broker instead of starting a
// second OpenCode conversation. Other subcommands pass through unchanged.

import { spawnSync } from 'node:child_process'
import { accessSync, constants, statSync } from 'node:fs'
import { delimiter, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const argv = process.argv.slice(2)
const broker = process.env.OPENCODE_AWF_BROKER
const token = process.env.OPENCODE_AWF_TOKEN
const sessionID = process.env.OPENCODE_AWF_SESSION || ''

function realOpenCode() {
  const override = process.env.OPENCODE_AWF_REAL_BIN
  if (override) return override
  const ownDir = dirname(fileURLToPath(import.meta.url))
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

async function main() {
  if (argv[0] !== 'run' || !broker || !token) return passthrough()
  const text = promptFromArgs(argv)
  if (!text) {
    process.stderr.write('awf opencode shim: missing prompt\n')
    process.exit(2)
  }
  let response
  try {
    response = await fetch(`${broker}/step`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token, text }),
    })
  } catch (error) {
    process.stderr.write(`awf opencode shim: ${error?.message ?? String(error)}\n`)
    process.exit(1)
  }
  let body
  try {
    body = await response.json()
  } catch {
    body = { ok: false, error: `broker answered HTTP ${response.status}` }
  }
  if (!response.ok || !body?.ok) {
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

await main()
