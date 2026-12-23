// One generated skill per installed workflow. The description carries what the
// workflow does, when it triggers, and which sibling skill not to pick. The body
// stays short: user-facing inputs, a dry-run hint when available, and the
// awf_run procedure. AWF's own prompts stay the detailed instructions.

const TRIGGERS = {
  'review-pr':
    'Runs the AWF review-pr workflow: reviews a pull request for correctness and security, posts the review, and loops on fixes. Use when the person asks to review a pull request, look at a PR, check a PR for bugs or security, or clear review findings on their PR. Do not use for a question about a PR (use awf-ask-pr), for replying to existing review comments (use awf-reply-pr), or for failing CI (use awf-fix-ci).',
  'reply-pr':
    'Replies to review comments and review threads on a pull request with AWF. Use when the person asks to answer review comments, respond to a reviewer, or resolve PR threads. Do not use for a full review (use awf-review-pr) or failing CI (use awf-fix-ci).',
  'fix-issue':
    'Fixes a GitHub issue or tracker ticket with AWF and opens a pull request. Use when the person asks to fix an issue, implement a ticket, or turn a bug report into a PR. Do not use for an existing pull request (use awf-review-pr or awf-fix-ci).',
  'fix-ci':
    'Fixes failing checks on a pull request with AWF. Use when the person asks to make CI green, fix failing checks, or repair a red pipeline on a PR. Do not use for a code review (use awf-review-pr) or replying to review comments (use awf-reply-pr).',
  'rebase-pr':
    'Rebases a pull request onto its base branch and resolves conflicts with AWF. Use when the person asks to rebase a PR, update a branch, or fix merge conflicts. Do not use to squash commits (use awf-squash-pr).',
  'squash-pr':
    "Squashes a pull request's commits into one and force-pushes the branch with AWF. Use when the person asks to squash a PR, combine commits, or clean up a PR branch. Do not use to rebase onto the base branch (use awf-rebase-pr).",
  ship:
    'Commits the named files in the local checkout with AWF, pushes the branch, waits for CI and returns green or the failing log; can also open the pull request and push a version tag. Use when the person asks to commit and push, ship, open a PR for local work, or tag a release. Do not use to rebase (use awf-rebase-pr) or to fix a red CI (use awf-fix-ci).',
  'ask-pr':
    'Answers one written question about a pull request from its thread and diff without changing anything. Use when the person asks a question about a PR or wants to understand a comment or change in a PR. Do not use for a full review (use awf-review-pr) or for replying to comments (use awf-reply-pr).',
  'tend-repo':
    "Runs the AWF daily maintenance pass on a repository: tends its memory, agenda and open work. Use when the person asks to tend a repository, run the daily repo pass, or refresh a repo's agenda. Do not use for one PR (use awf-review-pr) or one issue (use awf-fix-issue).",
  'publish-held':
    'Releases a held AWF publication through the publish gate. Use when the person asks to publish a held change, release a held PR or merge, or clear a held item. Do not use to list held items.',
  'file-upstream':
    'Files an issue on an upstream dependency with AWF and never opens a pull request. Use when the person asks to report a defect or file an issue in an upstream repository. Do not use to open a pull request there (use awf-create-pr), to fix an issue in this repository (use awf-fix-issue), or to review a PR (use awf-review-pr).',
  'create-pr':
    'Opens a pull request with a code change described in a request, on any repository, with no existing issue, using AWF. Use when the person asks to open a PR, make a pull request for a change, or send a change upstream without a tracked issue. Do not use to fix an existing issue (use awf-fix-issue), to report an upstream defect (use awf-file-upstream, which only opens an issue), or to review a PR (use awf-review-pr).',
  'fix-advisory':
    "Fixes a security advisory in a repository's composer.lock with AWF. Use when the person asks to fix a Composer advisory, CVE, or vulnerable dependency. Do not use for a general dependency bump.",
  'showcase-repo':
    "Refreshes a repository's showcase README with AWF. Use when the person asks to update a showcase, refresh a project README, or regenerate showcase output. Do not use for ordinary README edits.",
  'mail-recap':
    'Builds a recap of recent mail with AWF. Use when the person asks for a mail recap, inbox summary, or what arrived today. Do not use for sending mail.',
  'research-turn':
    'Runs one AWF research turn across sources. Use when the person asks for a research pass, a sourced summary, or a role to research a question. Do not use for a code review or a local codebase search.',
  'team-turn':
    'Runs one AWF team turn: a dot role answers in a team channel. Use when the person asks a team role to respond, continue a team channel, or run a team discussion. Do not use for a code review or a local code change.',
}

const FRENCH = {
  'review-pr': 'relire une PR, faire une code review, corriger les remarques de review',
  'reply-pr': 'répondre aux commentaires de review, répondre à un reviewer, résoudre les threads',
  'fix-issue': 'corriger une issue, implémenter un ticket, corriger un bug et ouvrir une PR',
  'fix-ci': 'CI rouge, checks en échec, rendre la CI verte',
  'rebase-pr': 'rebaser une PR, résoudre les conflits de merge',
  'squash-pr': "squasher ou écraser les commits d'une PR",
  ship: 'commit et push, livrer, ouvrir une PR pour le travail local, tagger une version, attendre la CI',
  'ask-pr': 'question sur une PR, expliquer une PR sans la modifier',
  'tend-repo': 'entretenir un dépôt, passage de maintenance',
  'publish-held': 'publier un élément en attente, libérer une publication retenue',
  'file-upstream': "créer une issue upstream, signaler un bug en amont (n'ouvre jamais de PR)",
  'create-pr': 'créer une PR, ouvrir une pull request pour un changement de code sans issue',
  'fix-advisory': 'corriger une advisory, une dépendance vulnérable ou un CVE',
  'showcase-repo': 'rafraîchir ou régénérer la vitrine du dépôt',
  'mail-recap': 'récap des mails, résumé de la boîte mail',
  'research-turn': 'tour de recherche, recherche documentée, synthèse sourcée',
  'team-turn': "faire intervenir l'équipe, répondre dans le canal team",
}

const INTERNAL_INPUTS = new Set([
  'event',
  'provider',
  'model',
  'review_model',
  'address_model',
  'claude_review_model',
  'claude_address_model',
  'autonomy',
  'classify',
  'identity',
  'budget',
  'delegates',
  'sandbox',
  'verify',
  'self_review',
  'agent',
])

const PLACEHOLDERS = {
  repo: 'owner/repo',
  pr: '123',
  issue: '42',
  question: 'Do we merge after the checks?',
  id: '<held-id>',
  role: 'reviewer',
  advisory: 'CVE-2026-1234',
  channel: 'team',
  ticket: 'ABC-12',
}

function compact(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim()
}

function clipped(text, limit) {
  const value = compact(text)
  if (value.length <= limit) return value
  const cut = value.slice(0, limit - 1)
  const space = cut.lastIndexOf(' ')
  return `${(space > limit * 0.6 ? cut.slice(0, space) : cut).trim()}…`
}

export function skillName(workflowName) {
  const slug = String(workflowName)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return `awf-${slug || 'workflow'}`.slice(0, 64).replace(/-+$/g, '')
}

// Compact descriptions: skill metadata is loaded on every parent request, so
// the full bilingual trigger table would charge every turn. Keep the first
// trigger sentence plus the short French cue; the body carries the procedure.
function knownDescription(known, french) {
  const first = compact(known).split(/(?<=\.)\s/)[0]
  const cue = french ? ` En français : ${compact(french)}.` : ''
  return clipped(`${first}${cue}`, 260)
}

export function workflowDescription(workflow) {
  const known = TRIGGERS[workflow.name]
  if (known) return knownDescription(known, FRENCH[workflow.name])
  const summary = compact(workflow.summary)
  const what = summary
    ? `Runs the AWF ${workflow.name} workflow: ${summary}`
    : `Runs the AWF ${workflow.name} workflow.`
  return clipped(`${what} Use when the person asks for this workflow or the task matches that description.`, 260)
}

function inputLine(input) {
  const flags = [input.required ? 'required' : 'optional']
  if (input.default !== undefined && input.default !== '') flags.push(`default: ${input.default}`)
  const why = input.description ? `: ${clipped(input.description, 160)}` : ''
  return `- \`${input.name}\` (${flags.join(', ')})${why}`
}

function visibleInputs(workflow) {
  return workflow.inputs.filter((input) => input.name !== 'sha' && (input.required || !INTERNAL_INPUTS.has(input.name)))
}

function exampleInputs(workflow) {
  const example = {}
  for (const input of workflow.inputs) {
    if (!input.required || input.name === 'sha') continue
    example[input.name] = PLACEHOLDERS[input.name] ?? `<${input.name}>`
  }
  return example
}

export function renderSkillBody(workflow) {
  const lines = [`# AWF workflow: ${workflow.name}`, '', '## Inputs']
  const inputs = visibleInputs(workflow)
  if (inputs.length === 0 && !workflow.inputs.some((input) => input.name === 'sha')) {
    lines.push('- none')
  } else {
    for (const input of inputs) lines.push(inputLine(input))
    if (workflow.inputs.some((input) => input.name === 'sha')) {
      lines.push('- `sha` (auto-filled by `awf_run` from GitHub when `repo` and `pr` are given; omit it)')
    }
  }
  if (workflow.inputs.some((input) => input.name === 'dry_run')) {
    lines.push('', 'Add `"dry_run": "true"` to inputs to run without posting, pushing or merging.')
  }
  lines.push(
    '',
    'Pass only the inputs above; everything else takes the workflow defaults.',
    '',
    '## Procedure',
    '',
    '1. Call `awf_run` once:',
    '',
    '```json',
    JSON.stringify({ workflow: workflow.name, inputs: exampleInputs(workflow) }, null, 2),
    '```',
    '2. End your turn. AWF shell steps run in the background and each agent step runs in a dedicated AWF worker subagent. You receive a background-result when the run ends. In a scripted headless run that cannot receive it, pass `"wait": true` to `awf_run` so the call blocks and returns the final result.',
    '3. Do not redo the workflow steps by hand, and do not start another AWF run until this one finishes. `awf_status` shows its status, worker session and log.',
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
