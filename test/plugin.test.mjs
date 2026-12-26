import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import plugin, { isReadOnlySubagent } from '../index.js'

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
  const synthetics = []
  const agents = new Map()
  const sessions = []
  const toolHooks = new Map()
  const sessionHooks = new Map()
  let skillTransform
  let toolTransform

  const ctx = {
    options: {},
    agent: {
      list: async () => ({ data: [...agents.values()] }),
      transform: async (callback) => {
        callback({
          list: () => [...agents.values()],
          update: (id, update) => {
            const agent = agents.get(id) ?? {
              id,
              name: id,
              mode: 'primary',
              hidden: false,
              permissions: [],
            }
            agents.set(id, agent)
            update(agent)
          },
        })
      },
    },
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
          add: (tool) => tools.set(tool.options?.namespace ? `${tool.options.namespace}_${tool.name}` : tool.name, tool),
          update: () => {},
          remove: (name) => tools.delete(name),
        }
        callback(editor)
      },
      reload: async () => {
        const editor = {
          add: (tool) => tools.set(tool.options?.namespace ? `${tool.options.namespace}_${tool.name}` : tool.name, tool),
          update: () => {},
          remove: (name) => tools.delete(name),
        }
        toolTransform?.(editor)
      },
      hook: async (name, callback) => toolHooks.set(name, callback),
    },
    session: {
      create: async (input) => {
        sessions.push(input)
        return { id: 'ses_worker', ...input }
      },
      get: async ({ sessionID }) => ({ id: sessionID, ...(sessionID === 'ses_child' ? { parentID: 'ses_1' } : {}), model: { providerID: 'test', id: 'model' } }),
      prompt: async (input) => {
        prompts.push(input)
        return { id: 'msg_1', sessionID: input.sessionID }
      },
      synthetic: async (input) => {
        synthetics.push(input)
        return { id: 'syn_1', sessionID: input.sessionID }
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
  return { ctx, skills, tools, prompts, synthetics, agents, sessions, toolHooks, sessionHooks }
}

test('setup registers the worker, skills and tools, then runs an agent step in the worker', async () => {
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
    historyDb: '/missing.db',
    workflowsDir,
    stateDir: join(root, 'state'),
    dataDir: join(root, 'data'),
    shimDir: join(root, 'shim'),
    pack: 'testpack',
    opencodeBin: '/bin/true',
    log: false,
  }
  const agent = (id, mode, ...permissions) => h.agents.set(id, { id, mode, permissions })
  agent('looks-only', 'subagent', { action: 'edit', resource: '*', effect: 'deny' })
  agent('writes', 'subagent')
  const cleanup = await plugin.setup(h.ctx)
  assert.deepEqual(h.agents.get('looks-only').permissions.slice(1), [
    { action: 'awf_run', resource: '*', effect: 'deny' },
    { action: 'skill', resource: 'awf-*', effect: 'deny' },
  ])
  assert.deepEqual(h.agents.get('writes').permissions, [])
  assert.equal(h.skills.length, 1)
  assert.equal(h.skills[0].id, 'awf-demo')
  const worker = h.agents.get('awf-worker')
  assert.equal(worker.mode, 'subagent')
  assert.equal(worker.hidden, true)
  for (const action of ['awf_run', 'awf_status', 'awf_follow', 'awf_gaps', 'subagent', 'question', 'skill', 'hashline_edit', 'lsp_diagnostics']) {
    assert.ok(worker.permissions.some((rule) => rule.action === action && rule.effect === 'deny'), `${action} must be denied`)
  }
  assert.ok(h.tools.has('awf_run'))
  assert.ok(h.tools.has('awf_status'))
  assert.ok(h.tools.has('awf_follow'))
  assert.ok(h.tools.has('awf_gaps'))
  assert.ok(!h.toolHooks.has('execute.after'), 'the history is read on demand, no tool call is watched')
  assert.match((await h.tools.get('awf_gaps').execute({}, {})).content, /No OpenCode history at .*missing\.db/)
  assert.ok(h.sessionHooks.has('context'))
  const system = []
  await h.sessionHooks.get('context')({ agent: 'orchestrator', system, tools: { awf_run: {} } })
  assert.equal(system.length, 1)
  assert.match(system[0].text, /call awf_run only when one matches/)
  assert.match(system[0].text, /do not open workflow files or pack sources/)
  assert.match(system[0].text, /awf-create-pr for a pull request with no existing issue/)
  assert.match(system[0].text, /demo\(repo, issue\)/)
  const workerSystem = []
  await h.sessionHooks.get('context')({ agent: 'awf-worker', system: workerSystem, tools: { awf_run: {} } })
  assert.equal(workerSystem.length, 0)
  const childSystem = []
  await h.sessionHooks.get('context')({ sessionID: 'ses_child', agent: 'executor', system: childSystem, tools: { awf_run: {} } })
  assert.equal(childSystem.length, 0, 'a subagent session must not be told to route to AWF')
  const rootSystem = []
  await h.sessionHooks.get('context')({ sessionID: 'ses_1', agent: 'executor', system: rootSystem, tools: { awf_run: {} } })
  assert.equal(rootSystem.length, 1)
  const agentSystem = []
  await h.sessionHooks.get('context')({ agent: 'explore', system: agentSystem, tools: { read: {} } })
  assert.equal(agentSystem.length, 0)

  // Registered after this plugin, so the transform never saw it.
  agent('late-reader', 'subagent', { action: 'edit', resource: '*', effect: 'deny' })
  await assert.rejects(
    h.tools.get('awf_run').execute(
      { workflow: 'demo', inputs: { repo: 'o/r', issue: '1' } },
      { sessionID: 'ses_child', agent: 'late-reader' },
    ),
    /read-only agent "late-reader" cannot start a workflow/,
  )
  assert.equal(h.sessions.length, 0)

  const result = await h.tools.get('awf_run').execute(
    { workflow: 'demo', inputs: { repo: 'o/r', issue: '1' } },
    { sessionID: 'ses_1' },
  )
  assert.match(result.content, /Started demo/)
  assert.equal(result.metadata.workerSessionID, 'ses_worker')
  assert.equal(h.sessions.length, 1)
  assert.equal(h.sessions[0].agent, 'awf-worker')
  assert.equal(h.sessions[0].title, 'AWF demo')
  assert.deepEqual(h.sessions[0].model, { providerID: 'test', id: 'model' })
  assert.equal(h.sessions[0].metadata.parentSessionID, 'ses_1')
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
  while (!h.synthetics.length && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  assert.equal(h.synthetics.length, 1)
  assert.equal(h.synthetics[0].sessionID, 'ses_1')
  assert.match(h.synthetics[0].text, /background-result kind="subagent"/)
  assert.match(h.synthetics[0].text, /ses_worker/)
  assert.match(h.synthetics[0].text, /state="completed"/)
  assert.equal(h.synthetics[0].metadata.workerSessionID, 'ses_worker')
  assert.equal(h.prompts.length, 1)
  assert.equal(h.prompts[0].delivery, 'queue')
  assert.equal(h.prompts[0].sessionID, 'ses_worker')
  assert.equal(h.prompts[0].text, 'agent step prompt')
  const log = readFileSync(join(root, 'data', 'runs', `${runId}.log`), 'utf8')
  assert.equal(log.includes('workflow answer'), true)
  assert.match(readFileSync(capture, 'utf8'), /demo\.yaml/)
  const statusText = await h.tools.get('awf_status').execute({ run: runId })
  assert.match(statusText.content, /completed/)
  assert.match(statusText.content, /worker ses_worker/)

  const progress = []
  const waited = await h.tools.get('awf_run').execute(
    { workflow: 'demo', inputs: { repo: 'o/r', issue: '2' }, wait: true },
    { sessionID: 'ses_1', progress: async (update) => progress.push(update) },
  )
  assert.match(waited.content, /completed/)
  assert.match(waited.content, /do not call awf_follow/)
  assert.equal(waited.metadata.status, 'completed')
  assert.equal(waited.metadata.workerSessionID, 'ses_worker')
  assert.ok(progress.length >= 1)
  assert.match(progress[0].status, /AWF demo/)
  await new Promise((resolve) => setTimeout(resolve, 50))
  assert.equal(h.synthetics.length, 1)
  await cleanup()
})

test('awf_run reports a failed agent step when the workflow still exits 0', async () => {
  const root = mkdtempSync(join(tmpdir(), 'awf-plugin-failed-'))
  const workflowsDir = join(root, 'workflows')
  mkdirSync(workflowsDir, { recursive: true })
  writeFileSync(join(workflowsDir, 'demo.yaml'), 'name: demo\nstates:\n  initial: work\n  work:\n    type: agent\n  done:\n    type: terminal\n')
  const states = join(root, 'xdg', 'awf', 'states')
  mkdirSync(states, { recursive: true })
  writeFileSync(join(states, 'wf-1.json'), JSON.stringify({ States: { work: { Status: 'failed' }, done: { Status: 'completed' } } }))
  const fakeAwf = join(root, 'awf')
  writeFileSync(fakeAwf, '#!/bin/sh\n[ "$1" = run ] && { echo "Workflow ID: wf-1"; exit 0; }\nexit 1\n')
  chmodSync(fakeAwf, 0o755)
  const previous = process.env.XDG_DATA_HOME
  process.env.XDG_DATA_HOME = join(root, 'xdg')
  const h = harness()
  h.ctx.options = { awfBin: fakeAwf, packsDir: join(root, 'none'), workflowsDir, dataDir: join(root, 'data'), opencodeBin: '/bin/true', log: false }
  const cleanup = await plugin.setup(h.ctx)
  try {
    const waited = await h.tools.get('awf_run').execute({ workflow: 'demo', wait: true }, { sessionID: 'ses_1' })
    assert.match(waited.content, /agent step failed: work/)
    assert.deepEqual(waited.metadata.failedSteps, ['work'])
    const status = await h.tools.get('awf_status').execute({})
    assert.match(status.content, /failed agent steps work/)

    await h.tools.get('awf_run').execute({ workflow: 'demo' }, { sessionID: 'ses_1' })
    const deadline = Date.now() + 5000
    while (!h.synthetics.length && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20))
    assert.match(h.synthetics[0].text, /state="error"/)
  } finally {
    if (previous === undefined) delete process.env.XDG_DATA_HOME
    else process.env.XDG_DATA_HOME = previous
    await cleanup()
  }
})

test('a read-only subagent is recognised from its own permissions', () => {
  const rule = (action, effect, resource = '*') => ({ action, resource, effect })
  const sub = (...permissions) => isReadOnlySubagent({ id: 'x', mode: 'subagent', permissions })
  assert.equal(sub(rule('edit', 'deny')), true)
  assert.equal(sub(rule('*', 'allow'), rule('shell', 'deny'), rule('shell', 'allow', 'gh *')), true)
  assert.equal(sub(rule('*', 'deny'), rule('read', 'allow')), true)
  assert.equal(sub(rule('edit', 'deny'), rule('edit', 'allow')), false)
  assert.equal(sub(rule('edit', 'deny', '*.lock')), false)
  assert.equal(sub(), false)
  assert.equal(isReadOnlySubagent({ id: 'plan', mode: 'primary', permissions: [rule('edit', 'deny')] }), false)
  assert.equal(isReadOnlySubagent({ id: 'awf-worker', mode: 'subagent', permissions: [rule('edit', 'deny')] }), false)
})
