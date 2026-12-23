// The history can weigh several gigabytes and SQLite answers in one go, so the
// read runs in its own thread and never blocks OpenCode.
import { DatabaseSync } from 'node:sqlite'
import { parentPort, workerData } from 'node:worker_threads'
import { coveredBy, findRepeats, readBlocks } from './history.js'

try {
  const db = new DatabaseSync(workerData.file, { readOnly: true })
  const read = readBlocks(db, workerData)
  db.close()
  parentPort.postMessage({ report: findRepeats(read, { limit: workerData.limit, covers: coveredBy(workerData.installed) }) })
} catch (error) {
  parentPort.postMessage({ error: String(error?.message ?? error) })
}
