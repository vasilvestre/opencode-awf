// One generated skill per installed workflow. The description is the trigger
// the model sees; the body says which inputs the tool expects.

const TRIGGERS = {
  'review-pr':
    'Use when the person asks to review a pull request, check a PR for correctness or security, or address review findings on their own PR.',
  'reply-pr':
    'Use when the person asks to answer review comments or review threads on a pull request.',
  'fix-issue':
    'Use when the person asks to fix a GitHub issue or turn a tracker ticket into a pull request.',
  'fix-ci':
    'Use when a pull request has failing checks or red CI and the person asks to make them green.',
  'rebase-pr':
    'Use when a pull request needs a rebase onto its base branch or conflict resolution.',
  'squash-pr':
    "Use when the person asks to squash a pull request's commits into one.",
  'ask-pr':
    'Use when the person asks a question about a pull request; answers from the PR thread and diff without changing anything.',
  'tend-repo':
    'Use for the daily maintenance pass on a repository.',
  'publish-held':
    'Use when a held publication needs a person to release it.',
  'file-upstream':
    'Use when a fix belongs in an upstream dependency and should be filed there.',
  'propose-links':
    'Use when the person asks to find or propose links for a project or profile.',
  'mail-recap':
    'Use when the person asks for a recap of recent mail.',
  'showcase-repo':
    'Use when the person asks to refresh a repository showcase or README.',
  'research-turn':
    'Use when the person asks for a research pass across sources.',
  'team-turn':
    'Use when a team channel needs one of the dot roles to answer.',
}

function compact(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim()
}

export function skillName(workflowName) {
  return `awf-${String(workflowName).toLowerCase().replace(/[^a-z0-9._-]/g, '-')}`
}

export function workflowDescription(workflow) {
  if (TRIGGERS[workflow.name]) return TRIGGERS[workflow.name]
  const summary = compact(workflow.summary)
  if (summary) return `Use for the AWF workflow ${workflow.name}: ${summary.slice(0, 220)}`
  return `Use when the person asks for the AWF workflow ${workflow.name}.`
}

function inputLine(input) {
  const flags = [input.type || 'string', input.required ? 'required' : 'optional']
  if (input.default !== undefined && input.default !== '') flags.push(`default: ${input.default}`)
  const why = input.description ? `: ${input.description}` : ''
  return `- \`${input.name}\` (${flags.join(', ')})${why}`
}

export function renderSkillBody(workflow) {
  const lines = [`# AWF workflow: ${workflow.name}`, '']
  if (workflow.summary) lines.push(workflow.summary, '')
  lines.push('## Inputs')
  if (workflow.inputs.length === 0) {
    lines.push('- none')
  } else {
    for (const input of workflow.inputs) lines.push(inputLine(input))
  }
  const required = workflow.inputs.filter((input) => input.required && input.default === undefined).map((input) => input.name)
  const example = Object.fromEntries(required.map((name) => [name, `<${name}>`]))
  lines.push(
    '',
    '## Run it in this session',
    'Call the `awf_run` tool with this workflow instead of doing its steps by hand:',
    '',
    '```json',
    JSON.stringify({ workflow: workflow.name, inputs: example }, null, 2),
    '```',
    '',
    'Shell steps run in the background. Each agent step arrives as a queued message in this conversation.',
    'After `awf_run` returns, end your turn so the first queued step can run.',
  )
  return lines.join('\n')
}

export function buildSkill(workflow) {
  const name = skillName(workflow.name)
  return {
    id: name,
    name,
    description: workflowDescription(workflow),
    autoinvoke: true,
    path: workflow.path,
    content: renderSkillBody(workflow),
  }
}
