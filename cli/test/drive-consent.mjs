// Run as a child of the synchronous setup command with an empty profile.
// Real rclone handles its normal loopback callback. Only Google is simulated.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createInterface } from 'node:readline'

const [rclone, ...args] = process.argv.slice(2)
const { RCLONE_CONFIG_GDRIVE_CLIENT_ID: id, RCLONE_CONFIG_GDRIVE_CLIENT_SECRET: secret } = process.env
assert.match(id, /^\d+-abc\.apps\.googleusercontent\.com$/)
assert.equal(secret, 'NEVER_ECHO')
const code = randomUUID()
let exchanged = false
let output = ''
const server = createServer(async (req, res) => {
  assert.equal(req.method, 'POST')
  assert.equal(req.url, '/token')
  let data = ''
  for await (const chunk of req) data += chunk
  const form = new URLSearchParams(data)
  assert.equal(form.get('grant_type'), 'authorization_code')
  assert.equal(form.get('code'), code)
  assert.ok(req.headers.authorization === 'Basic ' + Buffer.from(id + ':' + secret).toString('base64') ||
    (form.get('client_id') === id && form.get('client_secret') === secret))
  exchanged = true
  res.writeHead(200, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify({ token_type: 'Bearer', access_token: 'fixture', refresh_token: randomUUID(), expires_in: 3600 }))
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const base = 'http://127.0.0.1:' + server.address().port
const child = spawn(rclone, [...args, 'config_auth_no_browser', 'true'], {
  env: { ...process.env, RCLONE_CONFIG_GDRIVE_AUTH_URL: base + '/authorize', RCLONE_CONFIG_GDRIVE_TOKEN_URL: base + '/token',
    HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1', NO_PROXY: '127.0.0.1' },
  stdio: ['ignore', 'ignore', 'pipe'], timeout: 10000, windowsHide: true,
})
try {
  const closed = once(child, 'close')
  for await (const line of createInterface({ input: child.stderr })) {
    output += line + '\n'
    const url = /http:\/\/127\.0\.0\.1:\d+\/auth\?state=[\w-]+/.exec(line)?.[0]
    if (!url) continue
    const start = await fetch(url, { redirect: 'manual' })
    const request = new URL(start.headers.get('location'))
    assert.equal(request.origin + request.pathname, base + '/authorize')
    assert.equal(request.searchParams.get('client_id'), id)
    assert.equal(request.searchParams.get('scope'), 'https://www.googleapis.com/auth/drive.file')
    assert.equal(request.searchParams.get('access_type'), 'offline')
    const callback = new URL(request.searchParams.get('redirect_uri'))
    assert.equal(callback.origin, new URL(url).origin)
    callback.search = new URLSearchParams({ code, state: request.searchParams.get('state') })
    // rclone can close its listener before the browser gets the success
    // page. Require a successful exchange of the exact code in either case.
    try {
      assert.ok((await fetch(callback, { redirect: 'error' })).ok)
    } catch (err) {
      if (!['UND_ERR_SOCKET', 'ECONNRESET'].includes(err.cause?.code)) throw err
    }
  }
  assert.equal((await closed)[0], 0, output)
  assert.ok(exchanged)
} finally {
  if (child.exitCode === null) child.kill()
  server.close()
}
