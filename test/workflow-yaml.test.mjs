import assert from 'node:assert/strict'
import test from 'node:test'
import { buildSkill, skillName, workflowDescription } from '../lib/skills.js'
import { parseWorkflowYaml } from '../lib/workflow-yaml.js'

test('parses name, version, comments and inputs from a workflow', () => {
  const parsed = parseWorkflowYaml(
    `# Called when a PR is waiting for review.
# Second header line.
name: review-pr
version: "1.2.3"

inputs:
  - name: repo
    type: string
    required: true
    description: owner/name
  - name: pr
    type: string
    required: true
  - name: dry_run
    type: boolean
    required: false
    default: "false"
    description: show only

states:
  initial: done
`,
    'fallback',
  )
  assert.equal(parsed.name, 'review-pr')
  assert.equal(parsed.version, '1.2.3')
  assert.match(parsed.summary, /waiting for review/)
  assert.deepEqual(parsed.inputs, [
    { name: 'repo', type: 'string', required: true, description: 'owner/name', default: undefined },
    { name: 'pr', type: 'string', required: true, description: '', default: undefined },
    { name: 'dry_run', type: 'boolean', required: false, description: 'show only', default: 'false' },
  ])
})

test('builds one auto-invoke skill per workflow', () => {
  const workflow = {
    name: 'review-pr',
    path: '/tmp/review-pr.yaml',
    summary: 'Called by awf-gh.',
    inputs: [
      { name: 'repo', type: 'string', required: true, description: 'owner/name' },
      { name: 'pr', type: 'string', required: true, description: '' },
    ],
  }
  const skill = buildSkill(workflow)
  assert.equal(skill.id, 'awf-review-pr')
  assert.equal(skill.name, 'awf-review-pr')
  assert.equal(skill.autoinvoke, true)
  assert.equal(skill.path, '/tmp/review-pr.yaml')
  assert.match(skill.description, /Runs the AWF review-pr workflow/)
  assert.match(skill.description, /En français :/)
  assert.ok(skill.description.length <= 260)
  assert.equal(skill.description.includes('\n'), false)
  assert.match(skill.content, /`awf_run`/)
  assert.match(skill.content, /"workflow": "review-pr"/)
  assert.match(skill.content, /wait.*true/)
})

test('skill body hides internal inputs, auto-fills sha and suggests dry_run', () => {
  const workflow = {
    name: 'review-pr',
    path: '/tmp/review-pr.yaml',
    inputs: [
      { name: 'repo', type: 'string', required: true },
      { name: 'pr', type: 'string', required: true },
      { name: 'sha', type: 'string', required: true },
      { name: 'dry_run', type: 'boolean', required: false, description: 'no side effects' },
      { name: 'provider', type: 'string', required: false },
      { name: 'review_model', type: 'string', required: false },
      { name: 'autonomy', type: 'string', required: false },
      { name: 'sandbox', type: 'string', required: false },
    ],
  }
  const skill = buildSkill(workflow)
  assert.match(skill.content, /`sha` \(auto-filled/)
  assert.doesNotMatch(skill.content, /review_model|provider|autonomy|sandbox/)
  assert.match(skill.content, /"dry_run": "true"/)
  assert.match(skill.content, /\{\n  "workflow": "review-pr",\n  "inputs": \{\n    "repo": "owner\/repo",\n    "pr": "123"\n  \}\n\}/)
})

test('skill names follow the lowercase hyphen convention and stay under 64 chars', () => {
  assert.equal(skillName('custom_thing'), 'awf-custom-thing')
  const long = skillName('this_is_a_very_long_workflow_name_that_keeps_going_and_going_forever')
  assert.match(long, /^[a-z0-9]+(?:-[a-z0-9]+)*$/)
  assert.equal(long.length <= 64, true)
  assert.equal(long.includes('--'), false)
})

test('falls back to the workflow summary for unknown names', () => {
  const workflow = {
    name: 'custom_thing',
    path: '/tmp/x.yaml',
    summary: 'Does a custom thing across files. More text.',
    inputs: [],
  }
  assert.equal(skillName('custom_thing'), 'awf-custom-thing')
  assert.match(workflowDescription(workflow), /custom_thing workflow: Does a custom thing/)
  assert.match(buildSkill(workflow).content, /- none/)
})

test('lists the agent steps of a workflow and ignores other type fields', () => {
  const parsed = parseWorkflowYaml(`name: demo
inputs:
  - name: repo
    type: string
states:
  initial: prepare
  prepare:
    type: step
    command: |
      type: agent
      echo hi
    on_success: work
  # the model works here
  work:
    options:
      type: agent
    type: agent
    prompt: go

  review:
    type: "agent"
  done:
    type: terminal
`)
  assert.deepEqual(parsed.agentSteps, ['work', 'review'])
  assert.equal(parsed.inputs.length, 1)
})

test('create-pr description covers a change with no existing issue', () => {
  const skill = buildSkill({ name: 'create-pr', path: '/tmp/create-pr.yaml', inputs: [] })
  assert.match(skill.description, /no existing issue/)
  assert.match(skill.description, /En français :/)
  assert.ok(skill.description.length <= 260)
})

test('file-upstream description says it never opens a pull request', () => {
  const skill = buildSkill({ name: 'file-upstream', path: '/tmp/file-upstream.yaml', inputs: [] })
  assert.match(skill.description, /never opens a pull request/)
  assert.match(skill.description, /En français :/)
})
