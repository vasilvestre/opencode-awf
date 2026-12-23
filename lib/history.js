// Finds work that comes back in the local OpenCode history. Read only, and the
// result holds command names, counts and session ids: no prompt, no argument.

import { looksOnly, verbs } from './verbs.js'

const DAY = 86_400_000
const SHELL = new Set(['shell', 'bash'])
const MIN_BLOCKS = 5
const MIN_DAYS = 3
const COMPANION = 0.25
const SAME = 0.75

const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted.length ? sorted[Math.floor(sorted.length / 2)] : 0
}

function toolsOf(content) {
  if (!content) return []
  try {
    return JSON.parse(content)
      .filter((part) => part?.type === 'tool')
      .map((part) => ({ name: part.name ?? part.tool, command: part.state?.input?.command, status: part.state?.status }))
  } catch {
    return []
  }
}

// An absolute path ignores that directory and what it holds. Any other text
// ignores each path that contains it.
export const isIgnored = (directory, ignore) =>
  ignore.some((part) => (part.startsWith('/') ? directory === part || directory.startsWith(`${part}/`) : directory.includes(part)))

// One block is a run of consecutive model requests that only used the shell:
// the part a workflow could do in one call.
export function readBlocks(db, { since, ignore = [] }) {
  const sessions = db
    .prepare('select id, directory, agent from session_v2 where parent_id is null and time_updated >= ? order by time_updated')
    .all(since)
    .filter((s) => s.agent !== 'awf-worker' && !isIgnored(String(s.directory ?? ''), ignore))
  const parts = db.prepare(
    "select message_id as id, json_extract(data, '$.name') as name, json_extract(data, '$.state.input.command') as command, " +
      "json_extract(data, '$.state.status') as status from session_part where session_id = ? and type = 'tool' order by message_id, ordinal",
  )
  const messages = db.prepare(
    "select id, type, time_created as at, json_extract(data, '$.tokens.input') as input, json_extract(data, '$.tokens.cache.read') as cached, " +
      "json_extract(data, '$.tokens.cache.write') as written, json_extract(data, '$.content') as content " +
      "from session_message where session_id = ? and type in ('user', 'assistant') order by seq",
  )
  const blocks = []
  let tokens = 0
  for (const session of sessions) {
    const byMessage = new Map()
    for (const part of parts.all(session.id)) {
      if (!byMessage.has(part.id)) byMessage.set(part.id, [])
      byMessage.get(part.id).push(part)
    }
    let block = null
    const close = () => {
      if (block?.verbs.size) blocks.push(block)
      block = null
    }
    for (const message of messages.all(session.id)) {
      if (message.type === 'user') {
        close()
        continue
      }
      const size = (message.input ?? 0) + (message.cached ?? 0) + (message.written ?? 0)
      tokens += message.at >= since ? size : 0
      const inline = toolsOf(message.content)
      const tools = inline.length ? inline : (byMessage.get(message.id) ?? [])
      if (!tools.length || message.at < since || !tools.every((tool) => SHELL.has(tool.name))) {
        close()
        continue
      }
      const names = tools.flatMap((tool) => verbs(tool.command))
      if (!names.length) continue
      block ??= { session: session.id, directory: session.directory, at: message.at, verbs: new Set(), sizes: [], errors: 0 }
      names.forEach((name) => block.verbs.add(name))
      block.sizes.push(size)
      block.errors += tools.some((tool) => tool.status === 'error') ? 1 : 0
    }
    close()
  }
  return { sessions: sessions.length, tokens, blocks }
}

// Groups the blocks by what they do. A group is named by its costliest action
// and lists the commands that usually come with it.
export function findRepeats({ sessions, tokens, blocks }, { limit = 8, covers = () => '' } = {}) {
  const groups = new Map()
  for (const block of blocks) {
    // What one call would save at best: every request but the largest.
    block.saved = block.sizes.reduce((sum, size) => sum + size, 0) - Math.max(...block.sizes)
    for (const verb of block.verbs) {
      if (looksOnly(verb)) continue
      if (!groups.has(verb)) groups.set(verb, [])
      groups.get(verb).push(block)
    }
  }
  const saved = (list) => list.reduce((sum, block) => sum + block.saved, 0)
  const days = (list) => new Set(list.map((block) => Math.floor(block.at / DAY))).size
  const ranked = [...groups]
    .filter(([, list]) => list.length >= MIN_BLOCKS && days(list) >= MIN_DAYS)
    .sort((a, b) => saved(b[1]) - saved(a[1]))
  const kept = []
  for (const [verb, list] of ranked) {
    if (kept.length >= limit) break
    const own = new Set(list)
    // `git add` inside `git commit` is one habit, not two.
    if (kept.some((group) => group.list.filter((block) => own.has(block)).length >= SAME * Math.min(own.size, group.list.length))) continue
    kept.push({ verb, list })
  }
  return {
    sessions,
    tokens,
    repeats: kept.map(({ verb, list }) => {
      const beside = new Map()
      for (const block of list) for (const name of block.verbs) if (name !== verb) beside.set(name, (beside.get(name) ?? 0) + 1)
      const companions = [...beside].filter(([, n]) => n >= COMPANION * list.length).sort((a, b) => b[1] - a[1]).slice(0, 6)
      const workflow = covers([verb, ...companions.map(([name]) => name)])
      return {
        verb,
        with: companions.map(([name, n]) => ({ name, share: n / list.length })),
        times: list.length,
        sessions: new Set(list.map((block) => block.session)).size,
        days: days(list),
        directories: new Set(list.map((block) => block.directory)).size,
        requests: median(list.map((block) => block.sizes.length)),
        saved: saved(list),
        errors: list.filter((block) => block.errors).length,
        examples: [...new Set([...list].sort((a, b) => b.saved - a.saved).map((block) => block.session))].slice(0, 3),
        ...(workflow ? { workflow } : {}),
      }
    }),
  }
}

// The action an installed workflow takes over, by workflow name.
const TAKES_OVER = [
  ['rebase-pr', ['git rebase']],
  ['ship', ['git push', 'git commit', 'git add', 'git tag', 'gh pr create']],
  ['create-pr', ['gh pr create']],
  ['reply-pr', ['gh pr comment']],
  ['review-pr', ['gh pr review']],
]
export const coveredBy = (installed) => (names) =>
  TAKES_OVER.find(([workflow, actions]) => installed.includes(workflow) && actions.includes(names[0]))?.[0] ?? ''

const millions = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M` : `${Math.round(n / 1000)}k`)

export function formatRepeats(report, days) {
  if (!report.repeats.length) return `Read ${report.sessions} session(s) of the last ${days} days. Nothing comes back often enough to deserve a workflow.`
  const lines = [
    `Read ${report.sessions} session(s) of the last ${days} days, ${millions(report.tokens)} input tokens, cache included.`,
    'Shell work that comes back, by the tokens one workflow call would save at best. Groups overlap: do not add them up.',
  ]
  report.repeats.forEach((entry, index) => {
    const share = report.tokens ? ((100 * entry.saved) / report.tokens).toFixed(1) : '0'
    lines.push(
      '',
      `${index + 1}. ${entry.verb}: ${entry.times} times, ${entry.days} days, ${entry.directories} director${entry.directories === 1 ? 'y' : 'ies'}`,
      `   Saves up to ${millions(entry.saved)} (${share}%), ${entry.requests} request(s) each time, errors in ${entry.errors}.`,
    )
    if (entry.with.length) lines.push(`   Usually with: ${entry.with.map((item) => `${item.name} ${Math.round(100 * item.share)}%`).join(', ')}.`)
    lines.push(entry.workflow ? `   The installed workflow ${entry.workflow} may do this.` : '   No installed workflow does this.')
    lines.push(`   Sessions: ${entry.examples.join(', ')}.`)
  })
  lines.push(
    '',
    'Before you propose a workflow, read these sessions and look for reasons not to: steps that change each time, or a decision in the middle. ' +
      'Drop the group when you find them. Then propose shell steps, with an agent step only where a decision remains. Never create the workflow without a yes.',
  )
  return lines.join('\n')
}
