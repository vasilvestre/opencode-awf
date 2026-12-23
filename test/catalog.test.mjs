import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { discoverCatalog, findWorkflow, inputSignature, parsePackList } from '../lib/catalog.js'

function makePack(root, pack, workflow, body) {
  const dir = join(root, 'packs', pack, 'workflows')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, `${workflow}.yaml`), body)
}

function fakeAwf(dir, payload) {
  const file = join(dir, 'awf')
  writeFileSync(file, `#!/bin/sh\nprintf '%s' '${JSON.stringify(payload)}'\n`)
  chmodSync(file, 0o755)
  return file
}

test('parses pack lists and keeps only well-formed entries', () => {
  assert.deepEqual(
    parsePackList('[{"name":"p","workflows":["a"]},{"name":1}]'),
    [{ name: 'p', workflows: ['a'] }],
  )
})

test('active pack wins on duplicate workflow names', async () => {
  const root = mkdtempSync(join(tmpdir(), 'awf-catalog-'))
  const packs = join(root, 'packs')
  makePack(root, 'one', 'review-pr', 'name: review-pr\nversion: "1.0.0"\ninputs:\n  - name: repo\n    type: string\n    required: true\n')
  makePack(root, 'two', 'review-pr', 'name: review-pr\nversion: "2.0.0"\ninputs: []\n')
  makePack(root, 'two', 'only-two', 'name: only-two\nversion: "1.0.0"\n')
  makePack(root, 'two', 'review', '# Hidden helper.\nname: _review\nversion: "1.0.0"\n')
  const workflowsDir = join(root, 'workflows')
  mkdirSync(workflowsDir, { recursive: true })
  writeFileSync(join(workflowsDir, 'ask-pr.yaml'), 'name: ask-pr\nversion: "1.0.0"\n')
  const awf = fakeAwf(root, [
    { name: 'one', workflows: ['review-pr'] },
    { name: 'two', workflows: ['review-pr', 'only-two', 'review'] },
    { name: '(global)', workflows: ['ask-pr'] },
  ])
  const catalog = await discoverCatalog({ awfBin: awf, packsDir: packs, workflowsDir, pack: 'two' })
  assert.equal(catalog.available, true)
  assert.equal(catalog.activePack, 'two')
  assert.deepEqual(catalog.workflows.map((workflow) => workflow.name), ['only-two', 'review-pr', 'ask-pr'])
  assert.equal(findWorkflow(catalog, 'review-pr').pack, 'two')
  assert.equal(findWorkflow(catalog, 'review-pr').version, '2.0.0')
  assert.equal(findWorkflow(catalog, 'ask-pr').scope, '(global)')
  assert.equal(inputSignature(findWorkflow(catalog, 'review-pr')), 'review-pr')
})

test('falls back to mounted packs when awf workflow list is unavailable', async () => {
  const root = mkdtempSync(join(tmpdir(), 'awf-catalog-fallback-'))
  const packs = join(root, 'packs')
  makePack(root, 'bench', 'bench-task', 'name: bench-task\nversion: "1.0.0"\ninputs: []\n')
  const workflowsDir = join(root, 'workflows')
  mkdirSync(workflowsDir, { recursive: true })
  writeFileSync(join(workflowsDir, 'ask-pr.yaml'), 'name: ask-pr\nversion: "1.0.0"\n')
  const awf = join(root, 'awf')
  writeFileSync(awf, '#!/bin/sh\nprintf null\n')
  chmodSync(awf, 0o755)
  const catalog = await discoverCatalog({ awfBin: awf, packsDir: packs, workflowsDir, pack: '' })
  assert.equal(catalog.available, true)
  assert.equal(catalog.activePack, 'bench')
  assert.deepEqual(catalog.workflows.map((workflow) => workflow.name), ['bench-task', 'ask-pr'])
})

test('a configured packs directory adds the packs awf does not list', async () => {
  const root = mkdtempSync(join(tmpdir(), 'awf-catalog-explicit-'))
  const packsDir = join(root, 'packs')
  makePack(root, 'private', 'rebase-pr', 'name: rebase-pr\nversion: "1.0.0"\ninputs: []\n')
  makePack(root, 'off', 'fix-ci', 'name: fix-ci\nversion: "1.0.0"\ninputs: []\n')
  const workflowsDir = join(root, 'workflows')
  mkdirSync(workflowsDir, { recursive: true })
  writeFileSync(join(workflowsDir, 'squash-pr.yaml'), 'name: squash-pr\nversion: "1.0.0"\n')
  const awfBin = fakeAwf(root, [
    { name: 'off', enabled: false, workflows: ['fix-ci'] },
    { name: '(global)', workflows: ['squash-pr'] },
  ])
  const names = async (explicitPacks) =>
    (await discoverCatalog({ awfBin, packsDir, workflowsDir, pack: '', explicitPacks })).workflows.map((w) => w.name)
  assert.deepEqual(await names(true), ['rebase-pr', 'squash-pr'])
  assert.deepEqual(await names(false), ['squash-pr'])
})

test('reports an unavailable awf binary without throwing', async () => {
  const catalog = await discoverCatalog({ awfBin: join(tmpdir(), 'missing-awf'), packsDir: '/x', workflowsDir: '/y', pack: '' })
  assert.equal(catalog.available, false)
  assert.deepEqual(catalog.workflows, [])
})
