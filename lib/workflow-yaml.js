// Reads just what the plugin needs from a workflow YAML: name, version, header
// comments, the inputs list and which states are agent steps. The rest stays
// AWF's job.

export function unquote(value) {
  const text = String(value ?? '').trim()
  if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) {
    try {
      return JSON.parse(text)
    } catch {
      return text.slice(1, -1)
    }
  }
  if (text.length >= 2 && text.startsWith("'") && text.endsWith("'")) {
    return text.slice(1, -1).replaceAll("''", "'")
  }
  return text
}

function firstParagraph(lines) {
  const text = lines.join('\n').replace(/\r/g, '')
  const blocks = text.split(/\n\s*\n/)
  return blocks.map((block) => block.replace(/\s+/g, ' ').trim()).find(Boolean) ?? ''
}

export function parseWorkflowYaml(text, fallbackName = '') {
  const lines = String(text ?? '').split(/\r?\n/)
  const comments = []
  const inputs = []
  let name = fallbackName
  let version = ''
  let inPreamble = true
  let inInputs = false
  let current = null
  const agentSteps = []
  let inStates = false
  let stateIndent = 0
  let fieldIndent = 0
  let state = ''

  for (const line of lines) {
    if (inInputs) {
      if (/^\S/.test(line) && !line.startsWith('#')) {
        inInputs = false
      } else {
        const start = line.match(/^\s*-\s+name:\s*(.+?)\s*$/)
        if (start) {
          current = { name: unquote(start[1]), type: 'string', required: false, description: '', default: undefined }
          inputs.push(current)
          continue
        }
        if (!current) continue
        const field = line.match(/^\s+([A-Za-z_][\w-]*):\s*(.*)$/)
        if (!field) continue
        const key = field[1]
        const value = unquote(field[2])
        if (key === 'type') current.type = value || 'string'
        else if (key === 'required') current.required = value === 'true'
        else if (key === 'default') current.default = value
        else if (key === 'description') current.description = value
        continue
      }
    }

    if (inStates && /^\s+[^\s#]/.test(line)) {
      const indent = line.length - line.trimStart().length
      if (!stateIndent) stateIndent = indent
      const key = line.match(/^\s+([A-Za-z_][\w-]*):\s*$/)
      if (indent === stateIndent) {
        state = key ? key[1] : ''
        fieldIndent = 0
        continue
      }
      // Only a state's own fields count, not `type:` inside its options or in
      // the text of a command.
      if (!fieldIndent) fieldIndent = indent
      const type = line.match(/^\s+type:\s*([^\s#]+)/)
      if (state && indent === fieldIndent && type && unquote(type[1]) === 'agent') agentSteps.push(state)
      continue
    }
    if (/^\S/.test(line) && !line.startsWith('#')) inStates = false

    const topName = line.match(/^name:\s*(.+?)\s*$/)
    if (topName) {
      name = unquote(topName[1]) || fallbackName
      continue
    }
    const topVersion = line.match(/^version:\s*(.+?)\s*$/)
    if (topVersion) {
      version = unquote(topVersion[1])
      continue
    }
    if (/^inputs:\s*$/.test(line)) {
      inInputs = true
      inPreamble = false
      current = null
      continue
    }
    if (/^states:\s*$/.test(line)) {
      inStates = true
      inPreamble = false
      continue
    }
    if (inPreamble && /^#/.test(line)) {
      comments.push(line.replace(/^#\s?/, ''))
      continue
    }
    if (/^\s*$/.test(line)) continue
    if (/^\S/.test(line)) inPreamble = false
  }

  return {
    name: name || fallbackName,
    version,
    comments: comments.join('\n').trim(),
    summary: firstParagraph(comments),
    inputs,
    agentSteps,
  }
}
