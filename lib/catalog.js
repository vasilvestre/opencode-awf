import { execFile } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { parseWorkflowYaml } from './workflow-yaml.js'

const run = promisify(execFile)

export function parsePackList(stdout) {
  const parsed = JSON.parse(String(stdout ?? '').trim() || '[]')
  if (!Array.isArray(parsed)) throw new Error('awf workflow list did not return an array')
  return parsed.filter((pack) => pack && typeof pack.name === 'string' && Array.isArray(pack.workflows))
}

// AWF's workflow list reads the user's storage directory. A mounted pack
// directory and explicit workflows directory are enough to build the same
// catalog when the storage directory is empty or unreadable, as in a task
// container that only mounts /opt/awf.
function scanPacks(config) {
  const packs = []
  const read = (dir) => {
    try {
      return readdirSync(dir, { withFileTypes: true })
        .filter((entry) => entry.isFile() && /\.ya?ml$/.test(entry.name))
        .map((entry) => entry.name.replace(/\.ya?ml$/, ''))
        .sort()
    } catch {
      return []
    }
  }
  const packWorkflows = (name, dir) => {
    const workflows = read(dir)
    if (workflows.length) packs.push({ name, enabled: true, workflows })
  }
  try {
    for (const entry of readdirSync(config.packsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      packWorkflows(entry.name, join(config.packsDir, entry.name, 'workflows'))
    }
  } catch {
    // no packs directory: fall through to global workflows
  }
  packWorkflows('(global)', config.workflowsDir)
  return packs.sort((a, b) => a.name.localeCompare(b.name))
}

function orderedPacks(packs, requested) {
  const enabled = packs.filter((pack) => pack.enabled !== false).map((pack) => pack.name)
  const active = enabled.includes(requested) && requested !== '(global)'
    ? requested
    : enabled.find((name) => name !== '(global)')
  const order = [active, '(global)', ...enabled].filter((name, index, list) => name && list.indexOf(name) === index)
  return { active: active ?? '', names: order }
}

// Installed packs and global workflows, de-duplicated by workflow name with the
// active pack winning. The result is enough to build skills and start a run.
export async function discoverCatalog(config) {
  let packs
  try {
    const { stdout } = await run(config.awfBin, ['workflow', 'list', '--format', 'json'], {
      timeout: 5000,
      maxBuffer: 1024 * 1024,
    })
    packs = parsePackList(stdout)
    if (!packs.length) packs = scanPacks(config)
    else if (config.explicitPacks) {
      // AWF only lists its own storage. It can still answer with the global
      // workflows, which must not hide the packs of a configured packsDir.
      const listed = new Set(packs.map((pack) => pack.name))
      packs.push(...scanPacks(config).filter((pack) => !listed.has(pack.name)))
    }
  } catch (error) {
    packs = scanPacks(config)
    if (!packs.length) {
      return { available: false, activePack: '', packs: [], workflows: [], error: error?.message ?? String(error) }
    }
  }

  const { active, names } = orderedPacks(packs, config.pack)
  const byName = new Map(packs.map((pack) => [pack.name, pack]))
  const workflows = []
  const seen = new Set()
  const errors = []

  for (const name of names) {
    const pack = byName.get(name)
    if (!pack) continue
    const namesInPack = [...pack.workflows].filter((entry) => typeof entry === 'string').sort()
    for (const workflowName of namesInPack) {
      if (workflowName.startsWith('_')) continue
      if (seen.has(workflowName)) continue
      const path = name === '(global)'
        ? join(config.workflowsDir, `${workflowName}.yaml`)
        : join(config.packsDir, name, 'workflows', `${workflowName}.yaml`)
      if (!existsSync(path)) {
        errors.push({ workflow: workflowName, pack: name, reason: 'missing file' })
        continue
      }
      try {
        const parsed = parseWorkflowYaml(readFileSync(path, 'utf8'), workflowName)
        if (!parsed.name) parsed.name = workflowName
        // Hidden helpers are named with a leading underscore in the YAML and
        // are called only by another workflow; they are not entry points.
        if (parsed.name.startsWith('_')) continue
        workflows.push({ ...parsed, pack: name === '(global)' ? '' : name, scope: name, path })
        seen.add(workflowName)
      } catch (error) {
        errors.push({ workflow: workflowName, pack: name, reason: error?.message ?? String(error) })
      }
    }
  }

  return { available: true, activePack: active, packs: names, workflows, errors }
}

export function findWorkflow(catalog, name) {
  return catalog.workflows.find((workflow) => workflow.name === name)
}

export function inputSignature(workflow) {
  const required = workflow.inputs.filter((input) => input.required && input.default === undefined).map((input) => input.name)
  return required.length ? `${workflow.name}(${required.join(', ')})` : workflow.name
}
