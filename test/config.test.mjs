import assert from 'node:assert/strict'
import test from 'node:test'
import { resolveConfig } from '../lib/config.js'

const ENV_KEYS = ['AWF_PACK', 'DOTS_PACK', 'DOTS_HOME', 'STATE_DIR']

function withEnv(values, fn) {
  const saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]))
  for (const key of ENV_KEYS) delete process.env[key]
  Object.assign(process.env, values)
  try {
    return fn()
  } finally {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
  }
}

test('pass-through values come only from options and the environment', () => {
  withEnv({}, () => {
    const config = resolveConfig({ options: {} })
    assert.equal(config.dotsHome, '')
    assert.equal(config.stateDir, '')
    assert.equal(config.pack, '')
  })

  withEnv({ DOTS_HOME: '/srv/dots', STATE_DIR: '/srv/state', AWF_PACK: 'team', DOTS_PACK: 'other' }, () => {
    const config = resolveConfig({ options: {} })
    assert.equal(config.dotsHome, '/srv/dots')
    assert.equal(config.stateDir, '/srv/state')
    assert.equal(config.pack, 'team')
  })

  withEnv({ DOTS_HOME: '/env/dots', STATE_DIR: '/env/state', AWF_PACK: 'env' }, () => {
    const config = resolveConfig({ options: { dotsHome: '/opt/dots', stateDir: '/opt/state', pack: 'opt' } })
    assert.equal(config.dotsHome, '/opt/dots')
    assert.equal(config.stateDir, '/opt/state')
    assert.equal(config.pack, 'opt')
  })
})
