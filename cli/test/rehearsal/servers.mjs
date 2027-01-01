import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { createServer as http } from 'node:http'
import { createServer as https } from 'node:https'
import { json, text } from 'node:stream/consumers'
import { checkHttp, checkRequest } from '../contracts/check.mjs'
import { pair } from '../providers.mjs'

export async function services(t, lab, hosts) {
  async function listen(server, ...args) {
    server.listen(...args)
    await once(server, 'listening')
    t.after(() => { server.close(); server.closeAllConnections() })
    return server.address()
  }
  const seen = new Set()
  // Tailscale's real client reads this socket instead of a machine's daemon.
  await listen(http((req, res) => {
    assert.equal(req.method, 'GET')
    assert.equal(req.url, '/localapi/v0/status?peers=false')
    seen.add('tailscale status')
    res.setHeader('Content-Type', 'application/json')
    res.end(lab.run('tailscale', []))
  }), '/tmp/tailscaled.sock')
  const connect = await listen(http((req, res) => {
    assert.equal(req.method, 'GET')
    const [, vault, item] = /^\/v1\/vaults\/(\w+)\/items\/(\w+)$/.exec(req.url.split('?')[0])
    assert.ok(lab.items[vault]?.[item])
    seen.add('op item get')
    res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify(lab.items[vault][item]))
  }), 0, '127.0.0.1')
  await listen(http(async (req, res) => {
    const { tool, args, ...opts } = await json(req)
    assert.ok(['cf', 'op'].includes(tool))
    assert.ok(tool !== 'op' || args.slice(0, 2).join(' ') !== 'item get')
    res.end(lab.run(tool, args, opts))
  }), '/tmp/providers.sock')

  // gh secret set uses the environment public key and sends a sealed box.
  // Keep only the synthetic service-account receipt in our provider model.
  const { x } = generateKeyPairSync('x25519').publicKey.export({ format: 'jwk' })
  function github(method, url, data, headers) {
    checkRequest('github', method, url, data)
    const path = url.replace(/^\/repos\/owner\/homelab-config\/?/, '').split('?')[0]
    if (path === 'environments/production/secrets/public-key' && method === 'GET')
      return { key_id: '42', key: Buffer.from(x, 'base64url').toString('base64') }
    if (path === 'environments/production/secrets/OP_SERVICE_ACCOUNT_TOKEN' && method === 'PUT') {
      const tokens = Object.keys(lab.access)
      assert.equal(tokens.length, 1)
      assert.equal(data.key_id, '42')
      const sealed = Buffer.from(data.encrypted_value, 'base64')
      assert.equal(sealed.length, tokens[0].length + 48)
      assert.ok(!sealed.includes(tokens[0]))
      seen.add('gh secret set')
      lab.run('gh', ['secret', 'set', 'OP_SERVICE_ACCOUNT_TOKEN', '--env', 'production', '--repo', lab.repo],
        { data: tokens[0] })
      return {}
    }
    assert.equal(headers['x-github-api-version'], '2026-03-10')
    seen.add('gh api')
    return lab.github(path, method, data)
  }

  let denySecrets = true, rejectDashboard = true
  const { key, chain } = pair(lab.cwd, hosts[0], hosts.slice(1))
  await listen(https({ key: readFileSync(key), cert: readFileSync(chain) }, async (req, res) => {
    const { method, url, headers } = req
    const host = headers.host
    assert.ok(hosts.includes(host))
    assert.equal(req.socket.servername, host)
    const raw = await text(req)
    const type = headers['content-type']
    const data = type?.startsWith('application/x-www-form-urlencoded') || type === 'application/hujson' ? raw : raw ? JSON.parse(raw) : undefined
    const bearer = headers.authorization?.replace(/^(?:Bearer|token) /i, '')
    const opts = { method, data, bearer, headers: { 'Content-Type': type, Accept: headers.accept, Authorization: headers.authorization,
      'X-GitHub-Api-Version': headers['x-github-api-version'], 'If-Match': headers['if-match'] } }
    res.setHeader('Content-Type', 'application/json')
    if (host === 'api.github.com' && bearer === 'fixture-gh' && denySecrets && url.includes('/actions/secrets?')) {
      checkRequest('github', method, url, data)
      denySecrets = false
      res.writeHead(403)
      return res.end(JSON.stringify({ message: 'Fixture lacks repository secrets access' }))
    }
    if (host === 'api.github.com' && url === '/user') res.setHeader('X-OAuth-Scopes', 'repo, workflow')
    if (host === 'api.github.com' && bearer === 'fixture-gh')
      return res.end(JSON.stringify(github(method, url, data, headers)))
    if (data && typeof data !== 'string') assert.match(type, /^application\/json/)
    if (rejectDashboard && host === 'api.tailscale.com' && data?.description?.startsWith('homelab-appliances-')) {
      checkHttp(host, url, opts)
      rejectDashboard = false
      res.writeHead(400, { 'X-Tailscale-Request-ID': 'synthetic-approval-400' })
      return res.end(JSON.stringify({ message: 'Invalid issuer tag in fixture policy', token: bearer }))
    }
    seen.add(host)
    const reply = await lab.request(host, url, opts)
    if (host === 'api.tailscale.com' && url.includes('/acl')) {
      if (reply.etag) res.setHeader('ETag', reply.etag)
      res.writeHead(reply.status, { 'Content-Type': headers.accept })
      return res.end(reply.text)
    }
    res.end(JSON.stringify(reply))
  }), 443, '127.0.0.1')
  return { chain, connect: connect.port, seen }
}
