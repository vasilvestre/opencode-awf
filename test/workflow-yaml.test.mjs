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
  assert.match(skill.description, /review a pull request/i)
  assert.match(skill.content, /`awf_run`/)
  assert.match(skill.content, /"workflow": "review-pr"/)
})

test('falls back to the workflow summary for unknown names', () => {
  const workflow = {
    name: 'custom_thing',
    path: '/tmp/x.yaml',
    summary: 'Does a custom thing across files. More text.',
    inputs: [],
  }
  assert.equal(skillName('custom_thing'), 'awf-custom_thing')
  assert.match(workflowDescription(workflow), /custom_thing: Does a custom thing/)
  assert.match(buildSkill(workflow).content, /- none/)
})
