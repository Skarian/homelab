// CLI -> deployment vault references -> workerd, SQLite Durable Object and R2.
// No Wrangler session. Miniflare sends all outbound fetches to our test handler.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { build } from 'esbuild'
import { parse } from 'yaml'
import { readField } from '../dist/vault.mjs'
import { Providers, account, domain } from './providers.mjs'
import { checkHttp } from './contracts/check.mjs'

const enroll = createRequire(new URL('../../enroll/package.json', import.meta.url))
const { Miniflare, convertV4MiniflareOptions } = enroll('miniflare')
const { TOTP } = enroll('otpauth')
const read = path => readFileSync(new URL('../../' + path, import.meta.url), 'utf8')

function deployBindings(lab) {
  const steps = parse(read('.github/workflows/deploy.yml')).jobs.deploy.steps
  const values = {}
  for (const step of steps) for (const [name, ref] of Object.entries(step.env ?? {})) {
    const match = /^op:\/\/\$\{\{ env\.VAULT \}\}\/([^/]+)\/([^?]+)(?:\?attribute=value)?$/.exec(ref)
    if (!match || !lab.item(0, match[1])) continue
    values[name] = readField(lab.item(0, match[1]), match[2])
    assert.ok(values[name], 'Missing setup value for ' + name)
  }
  return values
}

test('the generated deployment, alert, installer and enrollment credentials work together in workerd', async t => {
  const lab = new Providers(t)
  let state
  const cloud = lab.cf.bind(lab)
  lab.cf = (args, env) => {
    const response = cloud(args, env)
    if (response.value && Object.hasOwn(response.policies[0].resources,
      'com.cloudflare.edge.r2.bucket.' + account + '_default_homelab-state')) {
      state = { accessKeyId: response.id, secretAccessKey: createHash('sha256').update(response.value).digest('hex') }
    }
    return response
  }
  await lab.execute()
  const settings = deployBindings(lab)
  assert.equal(settings.AWS_ACCESS_KEY_ID, state.accessKeyId)
  assert.equal(settings.AWS_SECRET_ACCESS_KEY, state.secretAccessKey)
  const config = JSON.parse(read('enroll/wrangler.jsonc'))
  const result = await build({ entryPoints: [fileURLToPath(new URL('../../enroll/' + config.main, import.meta.url))],
    bundle: true, format: 'esm', write: false, external: ['cloudflare:workers'], loader: { '.sh': 'text' } })
  const url = 'https://enroll.' + domain
  const dispatched = [], errors = []
  const mf = new Miniflare(convertV4MiniflareOptions({
    modules: true, script: result.outputFiles[0].text, compatibilityDate: config.compatibility_date,
    host: '127.0.0.1', port: 0, cf: {}, logRequests: false,
    durableObjects: { STORE: { className: config.durable_objects.bindings[0].class_name, useSQLite: true } },
    r2Buckets: { STATE: { id: 'homelab-state', s3Credentials: state } },
    bindings: {
      ...config.vars, DOMAIN: domain, PUBLIC_URL: url, HOSTS: JSON.stringify({ first: { generation: 1 } }),
      ROOT_HASHES: JSON.stringify({ first: { generation: 1, hash: '$6$fixture$' + 'x'.repeat(86) } }),
      GITHUB_REPO: lab.repo, GITHUB_TOKEN: settings.DISPATCH_TOKEN, MONITORING: 'true',
      INSTALL_TOTP: new URL(settings.INSTALLER_OTP).searchParams.get('secret'),
      ...Object.fromEntries(['DEPLOY_TOKEN', 'OPERATIONS_TOKEN', 'RECOVERY_SSH_KEY', 'TAILSCALE_CLIENT_ID',
        'TAILSCALE_CLIENT_SECRET'].map(name => [name, settings[name]])),
    },
    async outboundService(request) {
      const { hostname, pathname } = new URL(request.url)
      const type = request.headers.get('content-type')
      const bearer = request.headers.get('authorization')?.replace(/^Bearer /, '')
      try {
        const oauth = pathname.endsWith('/oauth/token')
        if (!oauth) assert.match(type, /^application\/json/)
        const data = oauth ? await request.text() : await request.json()
        checkHttp(hostname, pathname, { method: request.method, data, bearer, headers: {
          'X-GitHub-Api-Version': request.headers.get('x-github-api-version'), 'Content-Type': type,
        } })
        dispatched.push(pathname)
        if (hostname === 'api.github.com') {
          assert.equal(bearer, settings.DISPATCH_TOKEN)
          return Response.json({ workflow_run_id: 42 })
        }
        assert.equal(hostname, 'api.tailscale.com')
        if (oauth) {
          const form = new URLSearchParams(data)
          assert.equal(form.get('client_id'), readField(lab.item(0, 'tailscale'), 'client-id'))
          assert.equal(form.get('client_secret'), readField(lab.item(0, 'tailscale'), 'client-secret'))
          return Response.json({ access_token: 'fixture-access' })
        }
        assert.equal(bearer, 'fixture-access')
        return Response.json({ key: 'tskey-test-only', expires: new Date(Date.now() + 86400_000).toISOString() })
      } catch (err) {
        errors.push(err)
        return new Response('Unexpected outbound request', { status: 400 })
      }
    },
  }))
  t.after(() => mf.dispose())
  const token = settings.DEPLOY_TOKEN, monitor = settings.OPERATIONS_TOKEN
  async function call(path, auth, body, expected = 200) {
    const reply = await mf.dispatchFetch(url + path, { method: body ? 'POST' : 'GET',
      headers: { Authorization: 'Bearer ' + auth }, body: body && JSON.stringify(body) })
    if (errors.length) throw errors[0]
    assert.equal(reply.status, expected, path + ' returned ' + reply.status)
    return reply
  }
  await call('/hosts', monitor, undefined, 401)
  await call('/alerts', token, undefined, 401)
  await call('/alerts', monitor)
  await call('/import', token, {})
  await call('/open', token, {})
  const body = { network_interfaces: [{ mac: '52:54:00:12:34:56' }] }
  await call('/authorize', 'wrong', body, 401)
  assert.deepEqual(dispatched, [])
  const otp = new TOTP({ secret: new URL(settings.INSTALLER_OTP).searchParams.get('secret') }).generate()
  const grant = await (await call('/authorize', otp, body)).json()
  assert.equal(grant.name, 'first')
  const answer = await (await call('/answer', grant.token, { ...body, install_disk: 'b'.repeat(64) })).text()
  assert.ok(answer.includes(settings.RECOVERY_SSH_KEY))
  const nonce = answer.match(/first-boot\/([a-f0-9]{64})/)[1]
  await call('/enroll/keys', nonce, { host_keys: 'ssh-ed25519 AAAAHOST', ca: 'test', disks: [] })
  assert.deepEqual(dispatched, ['/repos/owner/homelab/actions/workflows/deploy.yml/dispatches',
    '/api/v2/oauth/token', '/api/v2/tailnet/-/keys'])
  const inventory = await (await call('/hosts', token)).json()
  assert.equal(inventory.hosts.first.state, 'registered')
  assert.doesNotMatch(JSON.stringify(inventory), /tskey-test-only|NEVER_ECHO/)
  await t.test('R2 lists state only with the issued S3 credential', { skip: !process.env.TEST_AWS }, async () => {
    const stateBucket = await mf.getR2Bucket('STATE')
    await stateBucket.put('first/terraform.tfstate', 'synthetic')
    const endpoint = new URL('/cdn-cgi/local/r2/s3', await mf.ready)
    assert.equal(endpoint.hostname, '127.0.0.1')
    const fake = lab.run.bind(lab)
    const run = promisify(execFile)
    lab.run = async (tool, args, opts) => {
      if (tool !== 'aws') return fake(tool, args, opts)
      assert.ok(opts.isolated)
      assert.equal(args.at(-2), '--endpoint-url')
      assert.equal(args.at(-1), 'https://' + account + '.r2.cloudflarestorage.com')
      const env = { ...opts.env, HOME: lab.cwd, AWS_CONFIG_FILE: join(lab.cwd, 'empty'),
        AWS_SHARED_CREDENTIALS_FILE: join(lab.cwd, 'unused'), AWS_MAX_ATTEMPTS: '1' }
      const list = e => run(process.env.TEST_AWS, [...args.slice(0, -1), endpoint.href],
        { env: e, cwd: lab.cwd, timeout: 10000 })
      await assert.rejects(list({ ...env, AWS_SECRET_ACCESS_KEY: 'bad-secret' }), /SignatureDoesNotMatch|AccessDenied|403/)
      const { stdout } = await list(env)
      assert.equal(JSON.parse(stdout).Contents[0].Key, 'first/terraform.tfstate')
      return stdout
    }
    await lab.proof()
  })
})
