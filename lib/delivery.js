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
//
// An assistant message with an error does not end the turn. OpenCode retries a
// lost connection or a busy provider in a new message, for minutes. It writes
// an `idle` message with the outcome once it has stopped for good.
export function collectStepResult(messages, promptId) {
  const index = messages.findIndex((message) => message?.id === promptId)
  if (index < 0) return { started: false, done: false, text: '', error: null }
  const rest = messages.slice(index + 1)
  const next = rest.findIndex((message) => message?.type === 'user')
  const after = next < 0 ? rest : rest.slice(0, next)
  const assistants = after.filter((message) => message?.type === 'assistant')
  const last = assistants.at(-1)
  const idle = after.find((message) => message?.type === 'idle')
  // The partial text of a failed attempt comes again in the retry.
  const text = assistants
    .filter((message) => !message.error)
    .flatMap(textParts)
    .join('\n')
    .trim()

  if (idle) {
    const failure = idle.error ?? last?.error
    if (idle.outcome === 'succeeded' || (!idle.outcome && !failure)) {
      return { started: true, done: true, text, error: null }
    }
    const detail = failure?.message || failure?.type || `agent step ${idle.outcome ?? 'failed'}`
    return { started: true, done: true, text: '', error: detail }
  }
  if (!last || last.error) return { started: true, done: false, text: '', error: null }

  const finished = Boolean(last?.finish)
  const final = finished
    ? last.finish !== 'tool-calls'
    : Boolean(last?.time?.completed) && !hasActiveTool(last)

  if (!final) return { started: true, done: false, text: '', error: null }
  return { started: true, done: true, text, error: null }
}
