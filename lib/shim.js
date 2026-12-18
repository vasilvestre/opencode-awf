import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const SOURCE = fileURLToPath(new URL('../shim/opencode.mjs', import.meta.url))

// AWF calls `opencode run <prompt>` for every agent step. This copy intercepts
// that call and asks the plugin broker to queue the prompt in this session.
export function ensureShim(shimDir) {
  mkdirSync(shimDir, { recursive: true })
  const target = join(shimDir, 'opencode')
  const content = readFileSync(SOURCE, 'utf8')
  let current = ''
  try {
    current = readFileSync(target, 'utf8')
  } catch {
    // missing on first run
  }
  if (current !== content) writeFileSync(target, content, { mode: 0o755 })
  chmodSync(target, 0o755)
  return target
}
