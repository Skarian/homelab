// Stand in for account operations that can't run against a local provider.
// Only the child's stdin and these two synthetic provider fields cross the socket.
import { request } from 'node:http'
import { once } from 'node:events'
import { text } from 'node:stream/consumers'

const [tool, ...args] = process.argv.slice(2)
const { OP_SERVICE_ACCOUNT_TOKEN, CLOUDFLARE_ACCOUNT_ID } = process.env
const req = request({ socketPath: '/tmp/providers.sock', method: 'POST' })
const reply = once(req, 'response')
req.end(JSON.stringify({ tool, args, data: process.stdin.isTTY ? undefined : await read(),
  env: { OP_SERVICE_ACCOUNT_TOKEN, CLOUDFLARE_ACCOUNT_ID } }))
const [res] = await reply
if (res.statusCode !== 200) throw new Error('Unexpected offline provider operation')
res.pipe(process.stdout)

async function read() {
  // Only 1Password writes receive a template. A generated key has none.
  if (tool === 'op' && args[0] === 'item' && ['create', 'edit'].includes(args[1]))
    return JSON.parse(await text(process.stdin) || 'null') ?? undefined
}
