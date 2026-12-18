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

test('returns an agent error', () => {
  const messages = [
    user('msg_1'),
    assistant('msg_2', '', { error: { type: 'provider', message: 'quota' } }),
  ]
  assert.equal(collectStepResult(messages, 'msg_1').error, 'quota')
})

test('accepts a completed assistant message without a finish field', () => {
  const messages = [user('msg_1'), assistant('msg_2', 'done', { time: { completed: 1 } })]
  assert.equal(collectStepResult(messages, 'msg_1').text, 'done')
})
