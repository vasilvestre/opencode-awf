// Pure helpers around ctx.session.context(). The plugin API returns the active
// context as an array or { data }, and message parts live in `content`.

export function messagesFromContext(result) {
  if (Array.isArray(result)) return result
  if (Array.isArray(result?.data)) return result.data
  if (Array.isArray(result?.messages)) return result.messages
  return []
}

export function textParts(message) {
  const parts = Array.isArray(message?.content) ? message.content : []
  return parts.filter((part) => part?.type === 'text' && typeof part.text === 'string').map((part) => part.text)
}

function hasActiveTool(message) {
  const parts = Array.isArray(message?.content) ? message.content : []
  return parts.some((part) => {
    if (part?.type !== 'tool') return false
    const status = part?.state?.status
    return status === 'streaming' || status === 'running' || status === 'pending'
  })
}

// Returns { started, done, text, error } for the turn opened by promptId.
export function collectStepResult(messages, promptId) {
  const index = messages.findIndex((message) => message?.id === promptId)
  if (index < 0) return { started: false, done: false, text: '', error: null }
  const after = messages.slice(index + 1)
  const assistants = after.filter((message) => message?.type === 'assistant')
  if (assistants.length === 0) return { started: true, done: false, text: '', error: null }

  const last = assistants.at(-1)
  if (last?.error) {
    const detail = last.error.message || last.error.type || 'agent step failed'
    return { started: true, done: true, text: '', error: detail }
  }

  const text = assistants.flatMap(textParts).join('\n').trim()
  const finished = Boolean(last?.finish)
  const final = finished
    ? last.finish !== 'tool-calls'
    : Boolean(last?.time?.completed) && !hasActiveTool(last)

  if (!final) return { started: true, done: false, text: '', error: null }
  return { started: true, done: true, text, error: null }
}
