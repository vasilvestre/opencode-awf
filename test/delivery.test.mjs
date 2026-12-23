import assert from 'node:assert/strict'
import test from 'node:test'
import { collectStepResult, messagesFromContext } from '../lib/delivery.js'

const user = (id) => ({ id, type: 'user', content: [{ type: 'text', text: 'prompt' }] })
const assistant = (id, text, extra = {}) => ({
  id,
  type: 'assistant',
  content: [{ type: 'text', text }],
  ...extra,
})

test('normalizes context shapes', () => {
  assert.deepEqual(messagesFromContext([1]), [1])
  assert.deepEqual(messagesFromContext({ data: [2] }), [2])
  assert.deepEqual(messagesFromContext({ messages: [3] }), [3])
  assert.deepEqual(messagesFromContext(null), [])
})

test('waits until the queued prompt appears', () => {
  assert.deepEqual(collectStepResult([], 'msg_1'), { started: false, done: false, text: '', error: null })
})

test('waits while the agent is still calling tools', () => {
  const messages = [
    user('msg_1'),
    assistant('msg_2', 'checking', { finish: 'tool-calls', time: { completed: 1 } }),
  ]
  assert.equal(collectStepResult(messages, 'msg_1').done, false)
})

test('returns the concatenated assistant text when the turn finishes', () => {
  const messages = [
    user('msg_1'),
    assistant('msg_2', 'first', { finish: 'tool-calls', time: { completed: 1 } }),
    assistant('msg_3', 'second', { finish: 'stop', time: { completed: 2 } }),
  ]
  assert.deepEqual(collectStepResult(messages, 'msg_1'), {
    started: true,
    done: true,
    text: 'first\nsecond',
    error: null,
  })
})

const idle = (outcome, error) => ({ id: 'msg_idle', type: 'idle', outcome, ...(error ? { error } : {}) })
const lost = { type: 'provider.transport', message: 'Connection lost' }

test('waits while OpenCode retries a failed request', () => {
  const messages = [user('msg_1'), assistant('msg_2', 'part', { finish: 'error', error: lost, time: { completed: 1 } })]
  assert.equal(collectStepResult(messages, 'msg_1').done, false)
  messages.push(assistant('msg_3', '', {}))
  assert.equal(collectStepResult(messages, 'msg_1').done, false)
})

test('returns only the retried answer after a failed request', () => {
  const messages = [
    user('msg_1'),
    assistant('msg_2', 'part', { finish: 'error', error: lost, time: { completed: 1 } }),
    assistant('msg_3', 'partial then whole', { finish: 'stop', time: { completed: 2 } }),
    idle('succeeded'),
  ]
  assert.deepEqual(collectStepResult(messages, 'msg_1'), {
    started: true,
    done: true,
    text: 'partial then whole',
    error: null,
  })
})

test('returns an agent error once the session is idle', () => {
  const messages = [user('msg_1'), assistant('msg_2', '', { finish: 'error', error: lost }), idle('failed', lost)]
  assert.equal(collectStepResult(messages, 'msg_1').error, 'Connection lost')
  assert.equal(collectStepResult([user('msg_1'), idle('interrupted')], 'msg_1').error, 'agent step interrupted')
})

test('ignores the turns that follow the step', () => {
  const messages = [
    user('msg_1'),
    assistant('msg_2', 'one', { finish: 'stop' }),
    idle('succeeded'),
    user('msg_3'),
    assistant('msg_4', '', { error: lost }),
    idle('failed', lost),
  ]
  assert.equal(collectStepResult(messages, 'msg_1').text, 'one')
})

test('accepts a completed assistant message without a finish field', () => {
  const messages = [user('msg_1'), assistant('msg_2', 'done', { time: { completed: 1 } })]
  assert.equal(collectStepResult(messages, 'msg_1').text, 'done')
})
