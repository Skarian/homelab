// Disposable 1Password Connect item reads. Never forward a request off the runner.
import { createServer } from 'node:http'
import { parentPort, workerData } from 'node:worker_threads'

const items = new Map(workerData.map(row => [`/v1/vaults/${row.vault.id}/items/${row.id}`, row]))
const server = createServer((req, res) => {
  const item = req.method === 'GET' && items.get(req.url.split('?')[0])
  res.writeHead(item ? 200 : 404, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify(item || { status: 404, message: 'Missing test item' }))
})
server.listen(0, '127.0.0.1', () => parentPort.postMessage(server.address().port))
