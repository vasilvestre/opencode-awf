import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const RULES = [
  { pattern: /\bgh\s+run\s+view\b|\bgh\s+pr\s+checks\b/, signature: 'github:ci-read', workflows: ['fix-ci'] },
  { pattern: /\bgh\s+pr\s+(view|diff|checkout|list|status)\b/, signature: 'github:pr-read', workflows: ['review-pr'] },
  { pattern: /\bgh\s+pr\s+(comment|review)\b/, signature: 'github:pr-reply', workflows: ['reply-pr'] },
  { pattern: /\bgh\s+issue\s+view\b/, signature: 'github:issue-read', workflows: ['fix-issue'] },
  { pattern: /\bgh\s+pr\s+create\b/, signature: 'github:pr-create', workflows: [] },
  { pattern: /\bgh\s+pr\s+merge\b/, signature: 'github:pr-merge', workflows: [] },
  { pattern: /\bgit\s+rebase\b/, signature: 'git:rebase', workflows: ['rebase-pr'] },
  { pattern: /\bgh\s+release\s+create\b|\b(?:npm|pnpm|yarn)\s+publish\b/, signature: 'release:publish', workflows: [] },
  { pattern: /\bcomposer\s+(update|require)\b|\b(?:npm|pnpm|yarn)\s+(install|add|update)\b/, signature: 'deps:update', workflows: [] },
]

const SUGGESTED = {
  'github:pr-create': 'create-pr',
  'github:pr-merge': 'merge-pr',
  'release:publish': 'release-package',
  'deps:update': 'update-dependencies',
}

export function classifyCommand(command) {
  if (typeof command !== 'string' || command.trim() === '') return null
  const line = command.replace(/\s+/g, ' ')
  for (const rule of RULES) {
    if (rule.pattern.test(line)) return { signature: rule.signature, workflows: [...rule.workflows] }
  }
  return null
}

export function suggestedWorkflow(signature) {
  return SUGGESTED[signature] || signature.replace(/[^a-z0-9]+/gi, '-').replace(/^-+|-+$/g, '').toLowerCase()
}

export function gapsFile(dataDir) {
  return join(dataDir, 'gaps.jsonl')
}

export function createGapTracker({ dataDir, log = () => {}, isWorkflowActive = () => false } = {}) {
  const states = new Map()

  function observe(event) {
    try {
      const tool = event?.tool
      const sessionID = event?.sessionID
      if (!tool || !sessionID) return
      if (event?.status === 'error') return
      if (isWorkflowActive(sessionID)) return
      let state = states.get(sessionID)
      if (!state) {
        state = { ranWorkflow: false, signatures: new Map() }
        states.set(sessionID, state)
      }
      if (tool === 'awf_run') {
        state.ranWorkflow = true
        return
      }
      if (typeof event?.input?.command !== 'string') return
      const signal = classifyCommand(event.input.command)
      if (!signal) return
      state.signatures.set(signal.signature, signal)
    } catch {
      // A detector must never break a tool call.
    }
  }

  function consumeIdle(sessionID) {
    try {
      if (!sessionID) return null
      if (isWorkflowActive(sessionID)) return null
      const state = states.get(sessionID)
      if (!state) return null
      states.delete(sessionID)
      if (state.ranWorkflow || state.signatures.size === 0) return null
      const signatures = [...state.signatures.values()]
      const matched = [...new Set(signatures.flatMap((item) => item.workflows))]
      const uncovered = signatures.filter((item) => item.workflows.length === 0).map((item) => item.signature)
      const record = {
        at: new Date().toISOString(),
        sessionID,
        signatures: signatures.map((item) => item.signature),
        matched,
        uncovered,
      }
      mkdirSync(dataDir, { recursive: true })
      appendFileSync(gapsFile(dataDir), `${JSON.stringify(record)}\n`)
      log('gap', { sessionID, matched: matched.length, uncovered: uncovered.length })
      return record
    } catch {
      return null
    }
  }

  function reset() {
    states.clear()
  }

  return { observe, consumeIdle, reset }
}

export function summarizeGaps(dataDir, limit = 200) {
  const file = gapsFile(dataDir)
  const records = []
  if (existsSync(file)) {
    for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
      if (!line.trim()) continue
      try {
        const parsed = JSON.parse(line)
        if (parsed && typeof parsed === 'object') records.push(parsed)
      } catch {
        // skip a torn line
      }
    }
  }

  const uncovered = new Map()
  const missed = new Map()
  for (const record of records) {
    for (const signature of Array.isArray(record.uncovered) ? record.uncovered : []) {
      const entry = uncovered.get(signature) ?? { signature, sessions: 0, suggested: suggestedWorkflow(signature) }
      entry.sessions += 1
      uncovered.set(signature, entry)
    }
    for (const workflow of Array.isArray(record.matched) ? record.matched : []) {
      const entry = missed.get(workflow) ?? { workflow, sessions: 0 }
      entry.sessions += 1
      missed.set(workflow, entry)
    }
  }

  const recent = records.slice(-limit).reverse()
  return {
    total: records.length,
    uncovered: [...uncovered.values()].sort((a, b) => b.sessions - a.sessions),
    missed: [...missed.values()].sort((a, b) => b.sessions - a.sessions),
    recent,
  }
}
