import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Worker } from 'node:worker_threads'
import { coveredBy, findRepeats, formatRepeats, isIgnored, readBlocks } from '../lib/history.js'
import { looksOnly, verbs } from '../lib/verbs.js'

const DAY = 86_400_000
const sqlite = await import('node:sqlite').catch(() => null)
const skip = sqlite ? false : 'node:sqlite needs Node 22.5'

test('a command becomes the names of what it runs, without its arguments', () => {
  assert.deepEqual(verbs('cd /srv && git -C "/a b" push --force origin secret-branch'), ['git push'])
  assert.deepEqual(verbs('FOO=token timeout 30 ./bin/sync.sh prod | tail -5; gh run watch 12'), ['sync.sh', 'gh run watch'])
  assert.deepEqual(verbs('git commit -m "fix && gh pr create" && git push'), ['git commit', 'git push'])
  assert.deepEqual(verbs("cat <<'EOF' > f\ngit push\nEOF\nssh host 'rm -rf x'"), ['ssh'])
  assert.deepEqual(verbs('docker compose -f a.yml exec app php x'), ['docker compose exec'])
  assert.deepEqual(verbs('ls -la; cat x'), [])
  assert.deepEqual(verbs(undefined), [])
})

test('reading alone is not a task', () => {
  for (const verb of ['git status', 'gh run watch', 'gh pr view', 'docker compose ps', 'ssh', 'npm test', 'git']) assert.equal(looksOnly(verb), true, verb)
  for (const verb of ['git push', 'git rebase', 'gh pr create', 'gh pr merge', 'docker compose up', 'sync.sh', 'systemctl restart', 'npm publish']) {
    assert.equal(looksOnly(verb), false, verb)
  }
})

test('an ignored path covers its content and not its neighbours', () => {
  assert.equal(isIgnored('/tmp/x', ['/tmp']), true)
  assert.equal(isIgnored('/home/me/tmp', ['/tmp']), false)
  assert.equal(isIgnored('/home/me/bench/a', ['bench']), true)
})

// A history with one message per request: [tool, command] or null for an edit.
function history(sessions) {
  const file = join(mkdtempSync(join(tmpdir(), 'awf-history-')), 'opencode.db')
  const db = new sqlite.DatabaseSync(file)
  db.exec(`create table session_v2 (id text, directory text, agent text, parent_id text, time_updated integer);
    create table session_message (id text, session_id text, type text, seq integer, time_created integer, data text);
    create table session_part (message_id text, session_id text, ordinal integer, type text, data text);`)
  for (const s of sessions) {
    db.prepare('insert into session_v2 values (?,?,?,?,?)').run(s.id, s.directory ?? '/p', s.agent ?? 'build', s.parent ?? null, s.at)
    const add = (type, data, seq) => db.prepare('insert into session_message values (?,?,?,?,?,?)').run(`${s.id}-${seq}`, s.id, type, seq, s.at, JSON.stringify(data))
    add('user', { text: 'my private words' }, 0)
    s.steps.forEach((command, i) => {
      const tool = { type: 'tool', name: command ? 'shell' : 'edit', state: { status: 'completed', input: command ? { command } : {} } }
      add('assistant', { tokens: { input: 1000, cache: { read: 9000 } }, content: s.inline ? [tool] : [] }, i + 1)
      if (!s.inline) db.prepare('insert into session_part values (?,?,?,?,?)').run(`${s.id}-${i + 1}`, s.id, 0, 'tool', JSON.stringify(tool))
    })
  }
  db.close()
  return file
}

const now = Date.now()
const SHIP = ['git status', null, 'git add secret.txt', 'git commit -m "x"', 'ls', 'git push origin main', 'gh run watch 5']
const habit = (over = {}) => Array.from({ length: 6 }, (_, i) => ({ id: `ship${i}`, at: now - i * DAY, steps: SHIP, inline: i % 2 === 0, ...over }))

test('repeated work is found, whichever table holds the tool calls', { skip }, () => {
  const db = new sqlite.DatabaseSync(history([...habit(), { id: 'once', at: now, steps: ['terraform apply', 'terraform apply'] }]), { readOnly: true })
  const read = readBlocks(db, { since: now - 30 * DAY })
  const report = findRepeats(read, { covers: coveredBy(['ship']) })
  assert.equal(report.sessions, 7)
  assert.equal(report.repeats.length, 1, 'add, commit and push are one habit; a single terraform run is none')
  const [entry] = report.repeats
  assert.equal(entry.times, 6)
  assert.equal(entry.days, 6)
  assert.equal(entry.requests, 4)
  assert.equal(entry.saved, 6 * 30_000)
  assert.equal(entry.workflow, 'ship')
  const text = formatRepeats(report, 30)
  assert.match(text, /6 times, 6 days, 1 directory/)
  assert.match(text, /gh run watch 100%/)
  assert.doesNotMatch(text, /secret|private|origin/)
})

test('workers, subagents, ignored directories and old sessions do not count', { skip }, () => {
  const cases = [{ agent: 'awf-worker' }, { parent: 'x' }, { directory: '/tmp/bench' }, { at: now - 90 * DAY }]
  for (const over of cases) {
    const db = new sqlite.DatabaseSync(history(habit(over)), { readOnly: true })
    assert.equal(readBlocks(db, { since: now - 30 * DAY, ignore: ['/tmp'] }).sessions, 0, JSON.stringify(over))
  }
})

test('the same work on one day is not a habit', { skip }, () => {
  const db = new sqlite.DatabaseSync(history(habit().map((s) => ({ ...s, at: now }))), { readOnly: true })
  const report = findRepeats(readBlocks(db, { since: now - 30 * DAY }))
  assert.deepEqual(report.repeats, [])
  assert.match(formatRepeats(report, 30), /Nothing comes back/)
})

test('the reader thread answers, and names the problem of an unknown schema', { skip }, async () => {
  const ask = (workerData) =>
    new Promise((resolve) => {
      const worker = new Worker(new URL('../lib/history-worker.js', import.meta.url), { workerData })
      worker.on('message', resolve)
    })
  const base = { since: now - 30 * DAY, ignore: [], limit: 5, installed: [] }
  const { report } = await ask({ ...base, file: history(habit()) })
  assert.equal(report.repeats[0].times, 6)
  const empty = join(mkdtempSync(join(tmpdir(), 'awf-history-')), 'empty.db')
  new sqlite.DatabaseSync(empty).close()
  assert.match((await ask({ ...base, file: empty })).error, /no such table/)
})
