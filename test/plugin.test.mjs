import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import plugin from '../index.js'

function fakeEditor(items) {
  return {
    list: () => items.map((item) => ({ ...item })),
    add: (item) => items.push({ ...item }),
    remove: (id) => {
      const index = items.findIndex((item) => item.id === id)
      if (index >= 0) items.splice(index, 1)
    },
  }
}

function harness() {
  const skills = []
  const tools = new Map()
  const prompts = []
  const toolHooks = new Map()
  const sessionHooks = new Map()
  let skillTransform
  let toolTransform

  const ctx = {
    options: {},
    skill: {
      transform: async (callback) => {
        skillTransform = callback
        callback(fakeEditor(skills))
      },
      reload: async () => skillTransform?.(fakeEditor(skills)),
    },
    tool: {
      transform: async (callback) => {
        toolTransform = callback
        const editor = {
          add: (tool) => tools.set(tool.name, tool),
          update: () => {},
          remove: (name) => tools.delete(name),
        }
        callback(editor)
      },
      reload: async () => {
        const editor = {
          add: (tool) => tools.set(tool.name, tool),
          update: () => {},
          remove: (name) => tools.delete(name),
        }
        toolTransform?.(editor)
      },
      hook: async (name, callback) => toolHooks.set(name, callback),
    },
    session: {
      prompt: async (input) => {
        prompts.push(input)
        return { id: 'msg_1', sessionID: input.sessionID }
      },
      context: async () => ({
        data: [
          { id: 'old', type: 'user', content: [{ type: 'text', text: 'hi' }] },
          { id: 'msg_1', type: 'user', content: [{ type: 'text', text: 'workflow prompt' }] },
          {
            id: 'msg_2',
            type: 'assistant',
            content: [{ type: 'text', text: 'workflow answer' }],
            finish: 'stop',
            time: { completed: 2 },
          },
        ],
      }),
      hook: async (name, callback) => sessionHooks.set(name, callback),
    },
  }
  return { ctx, skills, tools, prompts, toolHooks, sessionHooks }
}

test('setup registers skills, tools and runs an agent step inside the session', async () => {
  const root = mkdtempSync(join(tmpdir(), 'awf-plugin-'))
  const packsDir = join(root, 'packs')
  const workflowsDir = join(root, 'workflows')
  const packWorkflows = join(packsDir, 'testpack', 'workflows')
  mkdirSync(packWorkflows, { recursive: true })
  mkdirSync(workflowsDir, { recursive: true })
  writeFileSync(
    join(packWorkflows, 'demo.yaml'),
    `# Runs a demo step.
name: demo
version: "1.0.0"
inputs:
  - name: repo
    type: string
    required: true
  - name: issue
    type: string
    required: true
  - name: provider
    type: string
    required: false
    default: opencode

states:
  initial: done
  done:
    type: terminal
    status: success
`,
  )
  const capture = join(root, 'capture.txt')
  const fakeAwf = join(root, 'awf')
  writeFileSync(
    fakeAwf,
    `#!/bin/sh
if [ "$1" = "workflow" ] && [ "$2" = "list" ]; then
  printf '%s\\n' '[{"name":"testpack","enabled":true,"workflows":["demo"]}]'
  exit 0
fi
if [ "$1" = "run" ]; then
  printf '%s\\n' "$@" > "${capture}"
  opencode run "agent step prompt" --format json
  exit $?
fi
exit 1
`,
  )
  chmodSync(fakeAwf, 0o755)

  const h = harness()
  h.ctx.options = {
    awfBin: fakeAwf,
    packsDir,
    workflowsDir,
    stateDir: join(root, 'state'),
    dataDir: join(root, 'data'),
    shimDir: join(root, 'shim'),
    pack: 'testpack',
    opencodeBin: '/bin/true',
    log: false,
  }
  const cleanup = await plugin.setup(h.ctx)
  assert.equal(h.skills.length, 1)
  assert.equal(h.skills[0].id, 'awf-demo')
  assert.ok(h.tools.has('awf_run'))
  assert.ok(h.tools.has('awf_status'))
  assert.ok(h.tools.has('awf_follow'))
  assert.ok(h.tools.has('awf_gaps'))
  assert.ok(h.toolHooks.has('execute.after'))
  assert.ok(h.sessionHooks.has('experimental.idle'))

  const result = await h.tools.get('awf_run').execute(
    { workflow: 'demo', inputs: { repo: 'o/r', issue: '1' } },
    { sessionID: 'ses_1' },
  )
  assert.match(result.content, /Started demo/)
  const runId = result.metadata.runId

  const deadline = Date.now() + 5000
  let status = ''
  while (Date.now() < deadline) {
    const run = JSON.parse(readFileSync(join(root, 'data', 'runs', `${runId}.json`), 'utf8'))
    status = run.status
    if (status !== 'running') break
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  assert.equal(status, 'completed')
  assert.equal(h.prompts.length, 1)
  assert.equal(h.prompts[0].delivery, 'queue')
  assert.equal(h.prompts[0].sessionID, 'ses_1')
  assert.equal(h.prompts[0].text, 'agent step prompt')
  const log = readFileSync(join(root, 'data', 'runs', `${runId}.log`), 'utf8')
  assert.equal(log.includes('workflow answer'), true)
  assert.match(readFileSync(capture, 'utf8'), /demo\.yaml/)
  const statusText = await h.tools.get('awf_status').execute({ run: runId })
  assert.match(statusText.content, /completed/)
  await cleanup()
})
