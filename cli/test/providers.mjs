import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { execFileSync } from 'node:child_process'
import { IO, Stop, hex, executable, childEnv } from '../dist/io.mjs'
import { readField } from '../dist/vault.mjs'
import { credentials, options } from '../dist/setup/wizard.mjs'
import { verify } from '../dist/setup/proof.mjs'
import { checkHttp, checkRequest } from './contracts/check.mjs'

export const secret = 'NEVER_ECHO'
export const domain = 'example.test'
export const account = 'a'.repeat(32)
export const zone = 'c'.repeat(32)
export const id = i => i.toString(16).padStart(32, '0')
const flag = (args, name) => args[args.indexOf(name) + 1]
const json = JSON.stringify
const listing = (key, rows) => ({ [key]: rows, total_count: rows.length })

// Simulate the provider protocols, including the exact CLI arguments. No
// external command is run except local generation of a disposable TLS pair.
export class Providers extends IO {
  pollDelay = 0
  repo = 'owner/homelab'
  zones = [{ name: domain, id: zone, status: 'active', account: { id: account } }]
  vaults = []
  items = {}
  writes = []
  access = {}
  envs = {}
  repoVars = {}
  tokens = {}
  keys = {}
  records = []
  buckets = []
  services = []
  policy = '{\n  // Keep this private note\n  "grants": [],\n}'
  etag = '"v1"'
  features = { httpsEnabled: false, aclsExternallyManagedOn: false }
  preferences = { magicDNS: false }
  jobs = []
  output = []
  secrets = {}
  worker = false
  fleet = { first: { name: 'first', generation: 1, state: 'verified', address: '100.64.0.2' } }
  prompts = []
  consent = 0
  marker = ''
  get interactive() { return true }

  constructor(t) {
    super()
    this.cwd = this.home = realpathSync(mkdtempSync(join(tmpdir(), 'homelab-provider-')))
    t.after(() => {
      rmSync(this.cwd, { force: true, recursive: true })
      const log = this.output.join('\n')
      assert.doesNotMatch(log, /NEVER_ECHO|otpauth:|ops_|tskey-api-|github_pat_/)
      for (const items of Object.values(this.items)) for (const item of Object.values(items)) {
        for (const f of item.fields)
          if (['CONCEALED', 'OTP'].includes(f.type) && f.value.length > 12) assert.ok(!log.includes(f.value))
      }
    })
    for (const d of ['config', 'docs', '.ssh']) mkdirSync(join(this.cwd, d))
    for (const file of ['operations.md', 'staging.md']) writeFileSync(join(this.cwd, 'docs', file), '')
    writeFileSync(join(this.cwd, '.ssh/key.pub'), 'ssh-ed25519 AAAA')
    this.path = join(this.cwd, 'config/domain')
    writeFileSync(this.path, domain + '\n')
  }

  checkout() { return this.repo.toLowerCase() }
  log(line) { this.output.push(line) }
  guide(url, message, title) { this.log((title ? title + ' ' : '') + url + ' ' + message) }
  async ask(text, hiddenOrOpts) {
    const hidden = typeof hiddenOrOpts === 'boolean' ? hiddenOrOpts : !!hiddenOrOpts?.hidden
    this.prompts.push(text)
    if (text.startsWith('Email for')) return ''
    if (text.startsWith('Staging tester')) return hiddenOrOpts.defaultValue
    if (text.startsWith('Paste the new')) { assert.equal(hidden, true); return 'github_pat_' + hex(24) }
    if (text.includes('Tailscale API key')) { assert.equal(hidden, true); return 'tskey-api-' + hex(24) }
    if (text.startsWith('Type retired')) return 'retired'
    if (this.decline && text.includes(this.decline)) return 'no'
    return 'yes'
  }

  async confirm(message, allowYesOrOpts = false) {
    const opts = typeof allowYesOrOpts === 'boolean' ? { allowYes: allowYesOrOpts } : allowYesOrOpts
    if (opts.allowYes && this.yes) return
    if (!this.interactive) throw new Stop('Run this in a private interactive terminal. ' + message, 'input_required', 3)
    this.prompts.push(message)
    if (this.decline && message.includes(this.decline))
      throw new Stop(opts.cancelMessage ?? this.cancelHint ?? 'Cancelled. No changes were made.', 'cancelled', 130)
  }

  async choose(message, choices) {
    if (!this.interactive) throw new Stop('Run this in a private interactive terminal. ' + message, 'input_required', 3)
    this.prompts.push(message)
    if (this.decline && message.includes(this.decline) && message.startsWith('Use this Google account')) return 'stop'
    if (this.decline && message.includes(this.decline)) throw new Stop('Cancelled.', 'cancelled', 130)
    if (message.includes('Cloudflare domain')) {
      const idx = this.choice ? Number(this.choice) - 1 : 0
      return choices[idx]?.value ?? this.choice
    }
    if (message.includes('HTTPS certificate')) return 'import'
    return choices[0].value
  }

  async file(message) {
    if (message.includes('Desktop client')) {
      const file = join(this.cwd, 'app.json')
      const project = this.sameProject ? 111 : [111, 222, 333][this.consent++]
      writeFileSync(file, json({ installed: { client_id: project + '-abc.apps.googleusercontent.com', client_secret: secret } }))
      return file
    }
    if (message.includes('full chain')) {
      this.cert = pair(this.cwd, 'backup.staging.' + this.repoVars.LAB_DOMAIN)
      return this.cert.chain
    }
    return this.cert.key
  }

  run(tool, args, opts = {}) {
    const { data, env } = opts
    assert.doesNotMatch(args.join(' '), /NEVER_ECHO|otpauth:|ops_|tskey-api-|github_pat_/)
    if (tool === 'op' && args.at(-1) === '--help') return {
      'user get': '--me',
      'vault create': '--description',
      'item list': '--include-archive --vault', 'item get': '--reveal --vault',
      'item edit': '--reveal --vault', 'item create': '--reveal --ssh-generate-key --vault',
      'service-account create': '--raw --vault',
    }[args.slice(0, 2).join(' ')]
    if (tool === 'cf' && args.join(' ') === 'auth whoami') return json({ authenticated: true, tokenValid: true })
    if (tool === 'git') return this.dirty ? ' M config/domain' : ''
    if (tool === 'ssh-keygen') return '256 SHA256:AAAA test key'
    if (tool === 'tailscale') return json({ BackendState: 'Running', CurrentTailnet: { MagicDNSSuffix: 'lab.ts.net' },
      Self: { ID: 'node', UserID: 123 }, User: { 123: { LoginName: 'owner@lab.test' } } })
    if (tool === 'aws') {
      assert.equal(opts.isolated, true)
      assert.deepEqual(Object.keys(env).sort(), ['AWS_ACCESS_KEY_ID', 'AWS_DEFAULT_REGION', 'AWS_EC2_METADATA_DISABLED', 'AWS_SECRET_ACCESS_KEY', 'PATH'])
      assert.equal(env.AWS_SECRET_ACCESS_KEY, readField(this.item(0, 'terraform'), 'secret-access-key'))
      return '{}'
    }
    if (tool === 'op') return this.op(args, data, env)
    if (tool === 'cf') return json(this.cf(args, env))
    if (tool === 'gh') {
      if (args[0] === 'secret') {
        const target = flag(args, '--env'), key = args[2]
        assert.equal(flag(args, '--repo'), this.repo)
        assert.ok(data && !args.includes(data))
        this.writes.push('secret ' + key)
        this.envs[target].secrets[key] = String(this.writes.length)
        this.secrets[key] = data
        return ''
      }
      const method = flag(args, '--method')
      const route = args[args.indexOf('--method') + 2]
      assert.equal(flag(args, '--hostname'), 'github.com')
      assert.ok(args.includes('X-GitHub-Api-Version: 2026-03-10'))
      assert.equal(args.includes('--input'), data !== undefined)
      checkRequest('github', method, route.startsWith('/') ? route : '/' + route, data)
      return json(this.github(route.replace(/^repos\/[^/]+\/[^/]+\/?/, '').split('?')[0], method, data))
    }
    if (tool === 'rclone') {
      assert.equal(env.RCLONE_CONFIG_GDRIVE_CLIENT_SECRET, secret)
      const token = { refresh_token: this.forcedRefresh ?? secret + hex(8) }
      this.writes.push('consent')
      writeFileSync(flag(args, '--config'), '[gdrive]\ntoken = ' + json(token) + '\n')
      return ''
    }
    if (tool === 'openssl' && args[0] === 'verify') return ''
    assert.fail('Unexpected provider ' + tool)
  }

  op(args, data, env) {
    const [kind, action, key] = args
    // A desktop app account can authorize a read without an existing CLI session.
    if (kind === 'whoami') throw new Error('account is not signed in')
    if (kind === 'user') {
      assert.deepEqual(args, ['user', 'get', '--me', '--format=json'])
      return json({ id: 'u'.repeat(26), email: 'me@example.test', name: secret })
    }
    if (kind === 'service-account') {
      const token = 'ops_' + hex(24)
      const names = args.flatMap((v, i) => v === '--vault' ? [args[i + 1]] : [])
      this.writes.push('service ' + key)
      this.access[token] = names
      return token
    }
    if (kind === 'read') {
      const [, vault, item, field] = /^op:\/\/(\w{26})\/(\w{26})\/(.+)$/.exec(action)
      return readField(this.items[vault][item], field)
    }
    const permissions = env?.OP_SERVICE_ACCOUNT_TOKEN && this.access[env.OP_SERVICE_ACCOUNT_TOKEN]
    if (kind === 'vault') {
      if (action === 'get') return json(this.vaults.find(v => v.name === key))
      if (action === 'list') return json(this.vaults.filter(v => !permissions || permissions.some(s => s.startsWith(v.name + ':'))))
      assert.equal(action, 'create')
      this.writes.push('vault ' + key)
      const v = { name: key, id: String.fromCharCode(97 + this.vaults.length).repeat(26) }
      this.vaults.push(v)
      this.items[v.id] = {}
      return json(v)
    }
    assert.equal(kind, 'item')
    const vault = flag(args, '--vault'), rows = this.items[vault]
    if (action === 'list') return json(Object.values(rows))
    if (action === 'get') {
      if (key === '-') return data.map(e => {
        assert.equal(e.vault.id, vault)
        return json(rows[e.id])
      }).join('\n')
      return json(Object.values(rows).find(row => [row.title, row.id].includes(key)))
    }
    if (action === 'delete') {
      assert.ok(rows[key])
      delete rows[key]
      this.writes.push('delete ' + key)
      return ''
    }
    assert.ok(['create', 'edit'].includes(action))
    const ssh = args.includes('--ssh-generate-key=ed25519')
    if (ssh) assert.deepEqual([key, data], ['--category=ssh', undefined])
    const entry = ssh ? { title: flag(args, '--title'), category: 'SSH_KEY', fields: [
      { id: 'private_key', type: 'SSHKEY', label: 'private key', value: secret },
      { id: 'public_key', type: 'STRING', label: 'public key', value: 'ssh-ed25519 ' +
        Buffer.concat([Buffer.from('0000000b7373682d6564323535313900000020', 'hex'), randomBytes(32)]).toString('base64') }] } : structuredClone(data)
    if (action === 'create') {
      if (!ssh) assert.equal(key, '-')
      Object.assign(entry, { id: String(Object.keys(rows).length).padStart(26, '0'), vault: { id: vault }, version: 0 })
    } else assert.equal(entry.version, rows[key].version)
    entry.version++
    // Custom fields can have opaque IDs and live in an unnamed section.
    // Exercise that layout throughout setup, verification and rotation.
    for (const f of entry.fields) if (!f.id) {
      f.id = hex(13)
      f.section ??= { id: 'add more' }
      if (!entry.sections) entry.sections = []
      if (!entry.sections.some(s => s.id === f.section.id)) entry.sections.push({ ...f.section })
    }
    rows[entry.id] = entry
    this.writes.push(action + ' ' + entry.title)
    if (this.lost === entry.title) {
      this.lost = null
      throw new Stop('Lost vault reply')
    }
    return json(entry)
  }

  github(path, method, data) {
    const login = this.repo.split('/')[0]
    if (method !== 'GET') this.writes.push(method + ' ' + path)
    if (path === '/user') return { login }
    if (!path) return { id: 172, full_name: this.repo, owner: { login, id: 61 }, permissions: { admin: true }, default_branch: 'main' }
    if (path === 'actions/oidc/customization/sub') return { use_default: true, sub_claim_prefix: 'repo:' + this.repo }
    if (path === 'actions/permissions') return { enabled: true }
    if (path === 'contents/hosts.json') return { type: 'file', encoding: 'base64', content: Buffer.from('{"first":{"generation":1}}').toString('base64') }
    if (path === 'environments') return listing('environments', Object.keys(this.envs).map(name => ({ name })))
    if (path.startsWith('actions/workflows/')) {
      const file = path.split('/')[2]
      if (path.endsWith('/dispatches')) {
        assert.equal(data.ref, 'main')
        const inputs = data.inputs
        const label = file === 'credentials.yml' ? 'Credential check' : 'Credential rollout'
        const id = this.addJob(file, label + ' ' + inputs.receipt, inputs)
        if (this.lostDeploy && file === 'deploy.yml') {
          this.lostDeploy = false
          throw new Stop('Lost dispatch')
        }
        return { workflow_run_id: id }
      }
      if (path.endsWith('/runs')) return { workflow_runs: this.jobs.filter(j => j.path.endsWith(file)) }
      return { state: 'active', path: '.github/workflows/' + file }
    }
    if (path.startsWith('actions/runs/')) {
      const job = this.jobs[Number(path.split('/')[2]) - 1]
      if (path.endsWith('/jobs')) return listing('jobs', [{ name: job.path.includes('deploy') ? 'deploy' : 'verify', conclusion: job.conclusion }])
      return job
    }
    if (path === 'actions/variables') {
      if (data) { assert.ok(!(data.name in this.repoVars)); this.repoVars[data.name] = data.value; return {} }
      return listing('variables', Object.entries(this.repoVars).map(([name, value]) => ({ name, value })))
    }
    if (path === 'actions/variables/LAB_DOMAIN') return { value: this.repoVars.LAB_DOMAIN }
    if (path === 'actions/variables/LAB_ENABLED') {
      if (method === 'PATCH') {
        assert.equal(this.repoVars.LAB_ENABLED, 'false')
        assert.deepEqual(data, { name: 'LAB_ENABLED', value: 'true' })
        this.repoVars.LAB_ENABLED = data.value
      }
      return { value: this.repoVars.LAB_ENABLED }
    }
    if (path === 'actions/secrets') return listing('secrets', this.shared || [])
    const [, name, type, key] = path.split('/')
    if (!type) {
      if (method === 'PUT') this.envs[name] = { policy: data, variables: {}, secrets: {}, rules: [] }
      return this.envs[name].policy
    }
    const env = this.envs[name]
    if (type === 'deployment-branch-policies') {
      if (data) env.rules.push(data)
      return listing('branch_policies', env.rules)
    }
    const obj = env[type]
    if (data) { obj[data.name] = data.value; return {} }
    const valueKey = type === 'variables' ? 'value' : 'updated_at'
    if (key) return { name: key, [valueKey]: obj[key] }
    return listing(type, Object.entries(obj).map(([name, value]) => ({ name, [valueKey]: value })))
  }

  addJob(file, title, inputs, skipped = false) {
    const id = this.jobs.length + 1
    const failed = file === 'deploy.yml' ? this.failDeploy : this.failCheck
    this.jobs.push({ id, inputs, event: 'workflow_dispatch', head_branch: 'main', path: '.github/workflows/' + file,
      status: 'completed', run_attempt: 1, actor: { login: this.repo.split('/')[0] }, display_title: title,
      conclusion: skipped ? 'skipped' : failed ? 'failure' : 'success' })
    return id
  }

  cf(args, env) {
    const [kind, , action] = args
    if (kind === 'zones') {
      if (args.includes('--name')) return this.zones.filter(row => row.name === args.at(-1))
      const start = (Number(flag(args, '--page')) - 1) * 50
      return this.zones.slice(start, start + 50)
    }
    if (kind === 'dns') {
      if (action === 'create') { this.writes.push('dns'); this.records.push(JSON.parse(args.at(-1))) }
      return args.includes('--name-exact') ? this.records.filter(r => r.name === flag(args, '--name-exact')) : this.records
    }
    assert.equal(env.CLOUDFLARE_ACCOUNT_ID, account)
    if (kind === 'workers') return this.worker ? [{ script_name: 'homelab-enroll' }] : []
    if (action === 'permission-groups') return ['Workers Scripts Write', 'DNS Write', 'Zone Read', 'Workers Routes Write',
      'Workers R2 Storage Bucket Item Write', 'Cloudflare Tunnel Write', 'Workers R2 Storage Write'].map((name, i) => ({ name, id: id(i) }))
    if (kind === 'r2') {
      if (action === 'list') return { buckets: this.buckets.map(name => ({ name })) }
      this.buckets.push(args.at(-1))
      this.writes.push('bucket ' + args.at(-1))
      return { name: args.at(-1) }
    }
    assert.equal(kind, 'accounts')
    if (action === 'list') {
      const page = args.includes('--page') ? Number(flag(args, '--page')) : 1
      const size = Number(flag(args, '--per-page'))
      checkRequest('cloudflare', 'GET', '/accounts/' + account + '/tokens?page=' + page + '&per_page=' + size)
      return Object.values(this.tokens).slice((page - 1) * size, page * size)
    }
    if (action === 'create') {
      this.writes.push('cf-token ' + args[4])
      const key = id(this.writes.length)
      this.tokens[key] = { id: key, name: args[4], status: 'active', policies: JSON.parse(args.at(-1)) }
      if (this.lostIssue) { this.lostIssue = false; throw new Stop('Lost credential reply') }
      return { ...this.tokens[key], value: secret + hex(16) }
    }
    if (action === 'get') return this.tokens[args[3]]
    assert.equal(action, 'delete')
    this.writes.push('revoke ' + args[3])
    delete this.tokens[args[3]]
    return {}
  }

  async request(host, path, opts) {
    checkHttp(host, path, opts)
    const { data, method, bearer } = opts
    if (host === 'api.github.com') {
      assert.equal(path, '/repos/' + this.repo + '/actions/workflows/deploy.yml/dispatches')
      assert.equal(data.inputs.check_dispatch, 'true')
      assert.match(bearer, /^github_pat_/)
      return { workflow_run_id: this.addJob('deploy.yml', 'Enrollment dispatch check', data.inputs, true) }
    }
    if (host === 'acme-v02.api.letsencrypt.org') return { meta: { termsOfService: 'https://letsencrypt.org/documents/test.pdf' } }
    if (host === 'api.cloudflare.com') {
      assert.ok(bearer.startsWith(secret))
      return { success: true, ...(path.endsWith('/configurations') && { result: this.trialConfig }) }
    }
    if (host === 'enroll.' + this.repoVars.LAB_DOMAIN) {
      if (this.gate) {
        if (path === '/status') return this.gate
        assert.equal(path, '/hosts')
        return { hosts: this.registered ?? {}, open: this.gate.open, worker_commit: this.publishedSha }
      }
      assert.equal(path, '/hosts')
      return { hosts: this.fleet }
    }
    if (host === 'api.tailscale.com') {
      if (path.endsWith('/oauth/token')) return { access_token: secret }
      assert.match(bearer, /^tskey-api-/)
      if (path.endsWith('device/node')) return { nodeId: 'node', name: 'desktop.lab.ts.net' }
      if (path.endsWith('/acl/validate')) {
        this.validated = data
        return { status: 200, text: '{}' }
      }
      if (path === '/api/v2/tailnet/-/acl') {
        if (method === 'POST') {
          assert.equal(data, this.validated)
          if (opts.headers['If-Match'] !== this.etag) return { status: 412, text: '{"message":"Policy changed"}' }
          this.writes.push('policy')
          this.policy = data
          this.etag = '"changed-' + this.writes.length + '"'
        }
        return { status: 200, etag: this.etag, text: this.policy }
      }
      if (path.endsWith('/settings') || path.endsWith('/dns/preferences')) {
        const target = path.endsWith('/settings') ? this.features : this.preferences
        if (method !== 'GET') {
          this.writes.push(path.split('/').at(-1))
          Object.assign(target, data)
        }
        return { ...target }
      }
      if (path === '/api/v2/tailnet/-/services') {
        assert.equal(method, 'GET')
        return { vipServices: this.services }
      }
      if (path === '/api/v2/tailnet/-/services/svc:backup-staging') {
        if (method === 'PUT') {
          assert.deepEqual(data, { name: 'svc:backup-staging', ports: ['tcp:443'] })
          assert.equal(this.services.length, 0)
          this.services.push(data)
          this.writes.push('service')
        } else assert.equal(method, 'GET')
        return { ...this.services[0], addrs: ['100.64.2.1'] }
      }
      if (path.endsWith('keys?all=true')) return { keys: Object.values(this.keys) }
      if (method === 'POST') {
        assert.equal(path, '/api/v2/tailnet/-/keys')
        assert.match(data.description, /^[A-Za-z0-9 -]{1,50}$/)
        this.writes.push('tailscale')
        const key = 'ts' + this.writes.length
        this.keys[key] = { ...data, id: key, audience: 'aud-' + key }
        return { ...this.keys[key], key: secret + hex(12) }
      }
      const id = path.split('/').at(-1)
      if (method === 'DELETE') { this.writes.push('revoke ' + id); delete this.keys[id]; return {} }
      return this.keys[id]
    }
    if (host === 'oauth2.googleapis.com') {
      if (path === '/token') return { access_token: new URLSearchParams(data).get('client_id') }
      return { aud: bearer, scope: this.wrongScope ? 'drive' : 'https://www.googleapis.com/auth/drive.file' }
    }
    assert.equal(host, 'www.googleapis.com')
    if (path.includes('about?')) {
      assert.equal(path, '/drive/v3/about?fields=user(permissionId,emailAddress),storageQuota(limit,usage)')
      return {
        user: { permissionId: 'same-google-owner', emailAddress: 'personal@example.test' },
        storageQuota: { limit: '5497558138880', usage: '1649267441664', usageInDrive: '123' },
      }
    }
    if (method === 'POST') {
      this.writes.push('sentinel')
      this.marker = 'private-marker'
      return { id: this.marker }
    }
    if (path.includes('files?')) return { files: this.marker ? [{ id: this.marker, ownedByMe: true }] : [] }
    if (bearer.startsWith('333') && !this.readable) return null
    return { id: this.marker, trashed: false }
  }

  // Existing lab from before guided setup. No receipts or recovery vault.
  partialLab() {
    const { id } = JSON.parse(this.op(['vault', 'create', domain]))
    this.envs.production = {
      policy: { deployment_branch_policy: { custom_branch_policies: true, protected_branches: false } },
      rules: [{ name: 'main', type: 'branch' }], variables: {}, secrets: { OP_SERVICE_ACCOUNT_TOKEN: 'legacy' },
    }
    const entries = {
      cloudflare: { 'api-token': secret }, terraform: { 'access-key-id': 'access', 'secret-access-key': secret },
      tailscale: { 'client-id': 'client', 'client-secret': secret }, github: { 'actions-token': secret },
      recovery: { 'public-key': 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEB' },
      installer: { otp: 'otpauth://totp/Homelab?secret=' + 'A'.repeat(32) },
      'deploy-token': { password: secret },
      backup: { 'rclone-config': '[gdrive]\ntype = drive\nscope = drive.file\nclient_id = 444-old.apps.googleusercontent.com\n' +
        'client_secret = ' + secret + '\ntoken = {"refresh_token":"synthetic"}\n' },
    }
    for (const [title, values] of Object.entries(entries)) {
      this.op(['item', 'create', '-', '--vault', id], { title, category: 'LOGIN',
        fields: Object.entries(values).map(([label, value]) => ({
          label, value, type: label === 'otp' ? 'OTP' : label === 'public-key' ? 'STRING' : 'CONCEALED',
          ...(label === 'password' && { id: 'password', purpose: 'PASSWORD' }),
          ...(title === 'cloudflare' && { section: { id: 's'.repeat(26), label: 'Provider' } }),
        })),
      })
    }
  }

  item(vault, title) { return Object.values(this.items[this.vaults[vault].id]).find(e => e.title === title) }
  state() { return JSON.parse(readField(this.item(0, 'homelab-setup'), 'receipts')) }
  snapshot() {
    return structuredClone([this.writes, this.repoVars, this.envs, this.vaults, this.items, this.jobs, this.access,
      this.buckets, this.keys, this.tokens, this.services, this.records, readFileSync(this.path, 'utf8'),
      this.policy, this.features, this.preferences])
  }
  active() { this.repoVars.LAB_ENABLED = 'true'; this.worker = true }
  execute(command = 'init', args = {}, groups = []) {
    return credentials(this, options(command, args, groups), () => ['synthetic'])
  }
  rotate(groups = [], args = {}) { return this.execute('credentials rotate', args, groups) }
  proof(target = 'production', override = {}, status) {
    const variables = this.envs[target].variables
    const env = { ...this.repoVars, ...variables, GITHUB_REPOSITORY: this.repo, TARGET: target, VAULT: variables.OP_VAULT,
      TICKET: this.state().checks[target].ticket, OP_SERVICE_ACCOUNT_TOKEN: this.secrets[
        target === 'production' ? 'OP_SERVICE_ACCOUNT_TOKEN' : 'STAGING_VAULT_TOKEN'], ...override }
    return verify(this, env, status)
  }
}

export function pair(dir, host, aliases = []) {
  const chain = join(dir, 'test.crt'), key = join(dir, 'test.key'), config = join(dir, 'req.cnf')
  const names = [host, ...aliases].map(name => 'DNS:' + name).join(',')
  writeFileSync(config, `[req]\ndistinguished_name=dn\nprompt=no\nx509_extensions=ext\n[dn]\nCN=${host}\n[ext]\nsubjectAltName=${names}\n`)
  execFileSync(executable('openssl')[0], ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-config', config,
    '-keyout', key, '-out', chain], { cwd: dir, env: childEnv('openssl'), stdio: 'pipe' })
  return { key, chain }
}

// Synthetic GitHub results shared with the network-isolated installed CLI test.
const labels = {
  'credentials.yml': ['Credential check', 'verify'],
  'preflight.yml': ['Enrollment preflight', 'verify', 'recovery'],
  'enrollment.yml': ['Enrollment ISO', 'worker', 'distribution', 'iso'],
  'deploy.yml': ['Live trial', 'deploy (deploy)', 'public-tunnel', 'cleanup'],
  'backup-test.yml': ['Backup rehearsal', 'local', 'drive'],
}

export function withPreflight(p) {
  p.sha = '1'.repeat(40)
  const original = p.github.bind(p)
  p.github = function (path, method, data) {
    if (path === 'commits/main') return { sha: p.sha }
    if (path.endsWith('/dispatches')) {
      const name = path.split('/')[2]
      assert.notEqual(name, 'enrollment.yml', 'only the saved token dispatches the child')
      const { receipt } = data.inputs
      const first = data.inputs.activate_revision
      if (first) {
        assert.equal(name, 'deploy.yml')
        assert.equal(first, p.sha)
        assert.notEqual(p.repoVars.LAB_ENABLED, 'true')
        p.worker = true
        p.publishedSha = p.sha
        p.gate = { domain, open: false, locked: false, hosts: [{ name: 'first', generation: 1, state: 'pending', recorded: null }] }
      }
      const id = p.addJob(name, first ? 'First deployment ' + data.inputs.reason : labels[name][0] + ' ' + receipt, data.inputs)
      p.jobs[id - 1].head_sha = p.sha
      if (name === 'preflight.yml') {
        p.addJob('enrollment.yml', 'Enrollment ISO ' + receipt, { receipt })
        p.jobs.at(-1).head_sha = p.sha
      }
      if (name === p.lostReply) throw Error('lost response')
      return { workflow_run_id: id }
    }
    if (path.endsWith('/jobs')) {
      const run = p.jobs[Number(path.split('/')[2]) - 1]
      const names = run.inputs?.activate_revision ? ['deploy (deploy)'] : labels[run.path.split('/').at(-1)].slice(1)
      const jobs = names.map(name => ({ name: p.files ? 'homelab / ' + name : name, conclusion: p.skip === name ? 'skipped' : 'success' }))
      return { jobs, total_count: jobs.length }
    }
    return original(path, method, data)
  }
}
