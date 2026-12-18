// Reads just what the plugin needs from a workflow YAML: name, version, header
// comments and the inputs list. The rest stays AWF's job.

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
  }
}
