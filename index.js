// opencode-awf — OpenCode v2 plugin.
//
// Turns installed AWF workflows into auto-maintained skills, starts a workflow
// in a dedicated AWF worker subagent, and runs each agent step there through a
// loopback broker and a tiny `opencode` shim.
//
// `awf_gaps` reads the local OpenCode history and ranks the shell work that
// comes back. It proposes only: it never edits or installs a workflow.

import { existsSync, watch } from 'node:fs'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import { makeLogger } from '@vasilvestre/opencode-plugin-kit'
import { createBroker } from './lib/broker.js'
import { discoverCatalog, findWorkflow, inputSignature } from './lib/catalog.js'
import { resolveConfig } from './lib/config.js'
import { formatRepeats } from './lib/history.js'
import { followRun, formatRun, pickRun } from './lib/follow.js'
import { createRunManager, resolveExecutable, tailLog, WORKER_AGENT } from './lib/run.js'
import { buildSkill } from './lib/skills.js'

function runToolDescription(catalog) {
  const list = catalog.workflows.length
    ? catalog.workflows.map(inputSignature).join(', ')
    : 'none'
  return (
    'Run an installed AWF workflow in a dedicated AWF worker subagent instead of doing its steps by hand. ' +
    `Available: ${list}. ` +
    'The workflow shell steps run in the background and each agent step runs in the worker session. ' +
    'When the run ends, a background-result is sent back to this session. ' +
    'Pass wait: true to block this call until the run ends and return its final result instead.'
  )
}

function waitLimit(value, configMax) {
  const max = Number.isFinite(configMax) && configMax > 0 ? Math.round(configMax) : 0
  const ms = Number(value)
  const wanted = Number.isFinite(ms) && ms > 0 ? Math.round(ms) : max
  return max > 0 ? Math.min(wanted, max) : wanted
}

function runProgressText(run) {
  const tail = tailLog(run.logPath, 1).split(/\r?\n/).at(-1)?.trim().slice(-160) ?? ''
  return `AWF ${run.workflow} ${run.status} (run ${run.id})${tail ? `: ${tail}` : ''}`
}

function runInputSchema(catalog) {
  const names = catalog.workflows.map((workflow) => workflow.name)
  return {
    type: 'object',
    properties: {
      workflow: { type: 'string', ...(names.length ? { enum: names } : {}) },
      inputs: {
        type: 'object',
        additionalProperties: { type: 'string' },
        description: 'Workflow inputs as strings, for example { "repo": "owner/name", "pr": "123" }.',
      },
      wait: {
        type: 'boolean',
        description: 'Wait until the workflow ends and return its final result in this call instead of returning while running.',
      },
      waitMs: {
        type: 'integer',
        description: 'Maximum milliseconds wait:true may block. Defaults to the plugin waitTimeoutMs option.',
      },
    },
    required: ['workflow'],
    additionalProperties: false,
  }
}

function recentStatus(runs, input) {
  if (!runs) return 'The AWF runner is not available in this session.'
  const list = runs.recentRuns(10)
  if (!list.length) return 'No AWF workflow has been started by this plugin yet.'
  const wanted = typeof input?.run === 'string' ? input.run : ''
  const match = wanted ? pickRun(list, wanted) : null
  if (wanted && !match) return `No run matches "${wanted}".`
  const selected = match ? [match] : list
  return selected
    .map((run) => formatRun(run, match ? (Number.isInteger(input?.lines) ? input.lines : 20) : undefined))
    .join('\n\n')
}

function routingInstruction(workflows) {
  if (!workflows.length) return ''
  const list = workflows.map(inputSignature).join(', ')
  return (
    'Before any GitHub issue, pull request or CI work (including gh and git commands), ' +
    'check the awf-* skill descriptions and call awf_run only when one matches the request, unless the user explicitly asks not to use AWF. ' +
    'When no description matches, say that no AWF workflow covers it and do the work directly or ask the user; do not open workflow files or pack sources to look for one. ' +
    'Common matches: awf-fix-issue for fixing an issue or implementing a ticket, awf-create-pr for a pull request with no existing issue, ' +
    'awf-review-pr for reviewing a PR, awf-fix-ci for failing checks, awf-reply-pr for replying to review comments. ' +
    'AWF runs its agent steps in a dedicated worker subagent. ' +
    `Installed workflows: ${list}.`
  )
}

// A subagent that may not edit files, or may not use the shell, must not get
// both back through a workflow: the worker has them. The rule reads the agent's
// own permissions, so it needs no list of names and works with any agent set.
export function isReadOnlySubagent(agent) {
  if (agent?.mode !== 'subagent' || agent.id === WORKER_AGENT) return false
  const rules = Array.isArray(agent.permissions) ? agent.permissions : []
  return ['edit', 'shell'].some((action) => {
    const last = rules.filter((rule) => (rule.action === action || rule.action === '*') && rule.resource === '*').at(-1)
    return last?.effect === 'deny'
  })
}

// Runs the history reader in a thread and returns its text.
function gapsReport(config, installed, input, signal) {
  const days = Math.min(Math.max(Number.isInteger(input?.days) ? input.days : 30, 1), 365)
  const limit = Math.min(Math.max(Number.isInteger(input?.limit) ? input.limit : 5, 1), 20)
  if (!existsSync(config.historyDb)) return `No OpenCode history at ${config.historyDb}. Set the historyDb option.`
  return new Promise((resolve) => {
    const worker = new Worker(new URL('./lib/history-worker.js', import.meta.url), {
      workerData: { file: config.historyDb, since: Date.now() - days * 86_400_000, ignore: config.gapsIgnore, limit, installed },
    })
    let settled = false
    const finish = (text) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener?.('abort', stop)
      worker.terminate()
      resolve(text)
    }
    const stop = () => finish('Stopped before the end of the history.')
    const timer = setTimeout(() => finish(`The history took more than 2 minutes to read. Ask for fewer days than ${days}.`), 120_000)
    signal?.addEventListener?.('abort', stop)
    worker.on('message', ({ report, error }) => finish(error ? `Could not read the OpenCode history: ${error}` : formatRepeats(report, days)))
    worker.on('error', (error) => finish(`Could not read the OpenCode history: ${error?.message ?? error}`))
  })
}

export default {
  id: 'vasilvestre.opencode-awf',
  async setup(ctx) {
    const config = resolveConfig(ctx)
    if (!config.enabled) return
    const log = makeLogger('opencode-awf', ctx.options)
    config.opencodeBin = ctx.options?.opencodeBin || resolveExecutable('opencode', process.env.PATH, [config.shimDir]) || ''

    let catalog = await discoverCatalog(config)
    if (!catalog.available) {
      log('setup', { outcome: 'disabled', reason: 'awf_unavailable' })
      return
    }
    log('setup', { outcome: 'ready', workflows: catalog.workflows.length, activePack: catalog.activePack })

    // The transform below hides awf_run from the read-only subagents registered
    // before this plugin. A package loaded later adds its agents after it, so
    // the call itself checks again.
    async function assertMayStart(context) {
      if (typeof ctx.agent?.list !== 'function') return
      let agent
      try {
        const session = await ctx.session.get({ sessionID: context.sessionID })
        const id = context.agent ?? (session?.data ?? session)?.agent
        const listed = await ctx.agent.list()
        agent = (Array.isArray(listed) ? listed : listed?.data ?? []).find((item) => item.id === id)
      } catch {
        return
      }
      if (isReadOnlySubagent(agent)) {
        throw new Error(`the read-only agent "${agent.id}" cannot start a workflow, because its worker can edit files; report back instead`)
      }
    }

    if (ctx.agent?.transform) {
      await ctx.agent.transform((editor) => {
        for (const { id } of (editor.list?.() ?? []).filter(isReadOnlySubagent)) {
          editor.update(id, (agent) => {
            agent.permissions.push(
              { action: 'awf_run', resource: '*', effect: 'deny' },
              // The generated skills only explain how to call awf_run.
              { action: 'skill', resource: 'awf-*', effect: 'deny' },
            )
          })
        }
        editor.update(WORKER_AGENT, (agent) => {
          agent.name = 'AWF Worker'
          agent.mode = 'subagent'
          agent.hidden = true
          agent.description =
            'Runs one AWF workflow agent step in its own session. Start workflows with awf_run instead of delegating to this agent.'
          agent.instructions =
            'You are the dedicated AWF workflow worker. Each user message is one agent step from an AWF workflow. ' +
            'Do the step with your tools and reply with the result the workflow needs. ' +
            'Never call awf_run, and never ask the user questions.'
          // A worker step uses tools, not the workflow plugin, nested
          // subagents, questions, heavy plugin schemas or skill catalogs.
          // Denying them removes the tools and skill metadata from every
          // worker request.
          const denied = new Set([
            'awf_run',
            'awf_status',
            'awf_follow',
            'awf_gaps',
            'subagent',
            'question',
            ...(config.workerSkills ? [] : ['skill']),
            ...config.workerDeny,
          ])
          for (const action of denied) {
            agent.permissions.push({ action, resource: '*', effect: 'deny' })
          }
        })
      })
    }

    let generatedSkills = config.skills ? catalog.workflows.map(buildSkill) : []
    let previousSkillIDs = new Set()
    const watchers = new Map()

    let broker = createBroker({ ctx, log, stepTimeoutMs: config.stepTimeoutMs })
    try {
      await broker.listen()
    } catch (error) {
      log('broker', { status: 'failed' })
      broker = undefined
    }
    const runs = broker ? createRunManager({ ctx, config, broker, log }) : undefined

    if (config.skills) {
      await ctx.skill.transform((editor) => {
        const owned = new Set(previousSkillIDs)
        const existing = new Set(editor.list().map((skill) => skill.id).filter((id) => !owned.has(id)))
        for (const id of previousSkillIDs) editor.remove(id)
        const next = new Set()
        for (const skill of generatedSkills) {
          if (existing.has(skill.id)) continue
          editor.add(skill)
          next.add(skill.id)
        }
        previousSkillIDs = next
      })
    }

    let refreshing = null
    async function refreshCatalog() {
      if (refreshing) return refreshing
      refreshing = (async () => {
        const next = await discoverCatalog(config)
        if (!next.available) return catalog
        catalog = next
        if (config.skills) {
          generatedSkills = catalog.workflows.map(buildSkill)
          try {
            await ctx.skill.reload()
          } catch {
            // a reload failure keeps the previous skills
          }
        }
        try {
          await ctx.tool.reload()
        } catch {
          // a reload failure keeps the previous tool list
        }
        log('catalog', { workflows: catalog.workflows.length, activePack: catalog.activePack })
        return catalog
      })().finally(() => {
        refreshing = null
      })
      return refreshing
    }

    await ctx.tool.transform((editor) => {
      editor.add({
        name: 'run',
        description: runToolDescription(catalog),
        options: { namespace: 'awf', codemode: false },
        input: runInputSchema(catalog),
        execute: async (input, context) => {
          await assertMayStart(context)
          let workflow = findWorkflow(catalog, input?.workflow)
          if (!workflow) {
            await refreshCatalog()
            workflow = findWorkflow(catalog, input?.workflow)
          }
          if (!workflow) {
            const available = catalog.workflows.map((item) => item.name).join(', ')
            throw new Error(`unknown workflow "${input?.workflow ?? ''}"${available ? `; available: ${available}` : ''}`)
          }
          if (!runs) throw new Error('the in-session AWF runner is not available')
          const wait = input?.wait === true
          const started = await runs.start({
            workflow,
            inputs: input?.inputs ?? {},
            sessionID: context.sessionID,
            quiet: wait,
          })
          const where = started.workerSessionID
            ? ` in AWF worker ${started.workerSessionID}`
            : ' in this session'
          const metadata = {
            runId: started.runId,
            workflow: started.workflow,
            ...(started.workerSessionID ? { workerSessionID: started.workerSessionID } : {}),
          }
          if (wait) {
            const timeoutMs = waitLimit(input?.waitMs, config.waitTimeoutMs)
            const progress = typeof context?.progress === 'function' ? context.progress : null
            let lastProgress = ''
            let progressTimer
            const publishProgress = async (force = false) => {
              if (!progress) return
              const current = runs.recentRuns(10).find((run) => run.id === started.runId)
              if (!current) return
              const status = runProgressText(current)
              if (!force && status === lastProgress) return
              lastProgress = status
              try {
                await progress({ status })
              } catch {
                // A progress update must never break the run.
              }
            }
            if (progress) {
              await publishProgress(true)
              progressTimer = setInterval(() => {
                publishProgress().catch(() => {})
              }, config.progressIntervalMs)
              progressTimer.unref?.()
            }
            let waited
            try {
              waited = await runs.waitForRun(started.runId, { timeoutMs, signal: context?.signal })
            } catch (error) {
              // The user stopped the call that owns this run. Nobody would read
              // its result, and its worker would go on editing files.
              if (error?.name === 'AbortError') runs.stop(started.runId)
              throw error
            } finally {
              if (progressTimer) clearInterval(progressTimer)
              await publishProgress(true)
            }
            if (waited.timedOut) {
              const seconds = Math.round(timeoutMs / 1000)
              return {
                content:
                  `${formatRun(waited.run, 20)}\n\n` +
                  `Still running after ${seconds}s. Call awf_follow with run id ${started.runId} to keep waiting. Do not edit files while it runs.`,
                metadata: { ...metadata, status: waited.run.status },
              }
            }
            return {
              content: `${waited.text}\n\nThe run is over; do not call awf_follow.`,
              metadata: {
                ...metadata,
                status: waited.run.status,
                ...(waited.run.failedSteps?.length ? { failedSteps: waited.run.failedSteps } : {}),
              },
            }
          }
          return {
            content:
              `Started ${started.workflow} (run ${started.runId})${where}. Its agent steps run in the worker. ` +
              'End your turn; you will receive a background-result when the run ends. Use awf_status to inspect the run.',
            metadata,
          }
        },
      })

      editor.add({
        name: 'status',
        description: 'Show AWF workflows started by this plugin, their status and log path. Pass a run id for the log tail.',
        options: { namespace: 'awf', codemode: false },
        input: {
          type: 'object',
          properties: {
            run: { type: 'string', description: 'Run id or unique prefix.' },
            lines: { type: 'integer', description: 'Log lines to show for a selected run.' },
          },
          additionalProperties: false,
        },
        execute: async (input) => ({ content: recentStatus(runs, input) }),
      })

      editor.add({
        name: 'follow',
        description:
          'Show an AWF run status and log tail. With waitMs, wait up to 15 seconds for new log output or a status change. ' +
          'The wait is capped so a queued agent step can still run after this tool returns.',
        options: { namespace: 'awf', codemode: false },
        input: {
          type: 'object',
          properties: {
            run: { type: 'string', description: 'Run id or unique prefix. Defaults to a running workflow, else the latest run.' },
            lines: { type: 'integer', description: 'Log lines to show, default 20.' },
            waitMs: { type: 'integer', description: 'Milliseconds to wait for new output or a status change, capped at 15000.' },
          },
          additionalProperties: false,
        },
        execute: async (input) => {
          if (!runs) return { content: 'The AWF runner is not available in this session.' }
          return { content: await followRun({ listRuns: (limit) => runs.recentRuns(limit), ...input }) }
        },
      })

      if (config.gaps) {
        editor.add({
          name: 'gaps',
          description:
            'Find shell work that comes back in the local OpenCode history and could become an AWF workflow, ranked by the tokens it would save. Use it when the user asks what to automate. Read only.',
          options: { namespace: 'awf', codemode: false },
          input: {
            type: 'object',
            properties: {
              days: { type: 'integer', description: 'How far to look back, default 30.' },
              limit: { type: 'integer', description: 'How many groups to show, default 5.' },
            },
            additionalProperties: false,
          },
          execute: async (input, context) => ({
            content: await gapsReport(config, catalog.workflows.map((workflow) => workflow.name), input, context?.signal),
          }),
        })
      }
    })

    // A subagent does one delegated task and must not route it to a workflow.
    // Its session has a parent. An agent's mode is not enough: an agent with
    // mode `all` runs as either. A session never changes parent, so one lookup
    // per session is enough.
    const subagentSessions = new Map()
    async function isSubagentSession(sessionID) {
      if (!sessionID || typeof ctx.session?.get !== 'function') return false
      if (!subagentSessions.has(sessionID)) {
        try {
          const session = await ctx.session.get({ sessionID })
          subagentSessions.set(sessionID, Boolean((session?.data ?? session)?.parentID))
        } catch {
          return false
        }
      }
      return subagentSessions.get(sessionID)
    }

    if (ctx.session?.hook) {
      await ctx.session.hook('context', async (event) => {
        if (!Array.isArray(event?.system) || event.agent === WORKER_AGENT) return
        if (!event.tools || !Object.hasOwn(event.tools, 'awf_run')) return
        if (await isSubagentSession(event.sessionID)) return
        const text = routingInstruction(catalog.workflows)
        if (text) event.system.push({ type: 'text', text })
      })
    }

    const scheduleRefresh = (() => {
      let timer
      return () => {
        clearTimeout(timer)
        timer = setTimeout(() => {
          refreshCatalog().catch(() => {})
        }, 500)
      }
    })()

    function watchDir(dir) {
      if (!dir || !existsSync(dir) || watchers.has(dir)) return
      try {
        const watcher = watch(dir, { persistent: false }, scheduleRefresh)
        watcher.on('error', () => {
          watcher.close()
          watchers.delete(dir)
        })
        watchers.set(dir, watcher)
      } catch {
        // watching is best effort
      }
    }

    function watchCatalogDirs() {
      watchDir(config.packsDir)
      watchDir(config.workflowsDir)
      for (const workflow of catalog.workflows) {
        if (workflow.pack) {
          watchDir(join(config.packsDir, workflow.pack))
          watchDir(join(config.packsDir, workflow.pack, 'workflows'))
        }
      }
    }
    watchCatalogDirs()

    return async () => {
      for (const watcher of watchers.values()) watcher.close()
      watchers.clear()
      await broker?.close()
    }
  },
}
