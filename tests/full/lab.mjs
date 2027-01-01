// One long-lived set of outside providers for the full rehearsal: GitHub,
// Cloudflare, R2, Tailscale and 1Password. State survives a restart. The
// enrollment Worker is the published bundle in Miniflare, and dispatched
// workflows run the real files through actions.mjs.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer as http } from 'node:http'
import { createServer as https } from 'node:https'
import { createRequire } from 'node:module'
import { dirname, join, relative } from 'node:path'
import { buffer, json, text } from 'node:stream/consumers'
import { fileURLToPath } from 'node:url'
import { hex } from '../../cli/dist/io.mjs'
import { readField } from '../../cli/dist/vault.mjs'
import { Providers, account, domain, zone } from '../../cli/test/providers.mjs'
import { execute, title } from './actions.mjs'

const engine = fileURLToPath(new URL('../..', import.meta.url))
const { build } = createRequire(join(engine, 'cli/package.json'))('esbuild')
const { Miniflare, convertV4MiniflareOptions } = createRequire(join(engine, 'enroll/package.json'))('miniflare')
const { parse } = createRequire(join(engine, 'cli/package.json'))('yaml')
const work = process.env.FULL_WORK
const gateway = '10.99.0.1'
const saved = ['vaults', 'items', 'access', 'envs', 'repoVars', 'tokens', 'keys', 'records', 'buckets', 'policy', 'etag', 'features',
  'preferences', 'jobs', 'secrets', 'worker', 'marker', 'times', 'pulls', 'devices', 'authkeys', 'published', 'masks', 'writes']
class Refused extends Error { constructor(status, message) { super(message); this.status = status } }
const now = () => new Date().toISOString()

class Lab extends Providers {
  work = work
  engine = engine
  origin = join(work, 'origin.git')
  tool = join(work, 'bin/provider')
  terraform = process.env.FULL_TERRAFORM
  agent = join(work, 'agent.sock')
  revision = readFileSync(join(work, 'revision'), 'utf8').trim()
  times = {}
  pulls = []
  devices = {}
  authkeys = {}
  masks = []
  env = {
    vars: () => ({ ...this.repoVars, ...this.envs.production?.variables }),
    secrets: () => ({ ...this.secrets }),
  }
  constructor() {
    super({ after() {} })
    this.stateFile = join(work, 'state.json')
    if (existsSync(this.stateFile)) Object.assign(this, JSON.parse(readFileSync(this.stateFile, 'utf8')))
  }
  save() {
    writeFileSync(this.stateFile + '.new', JSON.stringify(Object.fromEntries(saved.map(k => [k, this[k]]))))
    renameSync(this.stateFile + '.new', this.stateFile)
  }
  record(line) { appendFileSync(join(work, 'lab.log'), now() + ' ' + line + '\n') }
  git(...args) { return execFileSync('git', ['-C', this.origin, ...args], { encoding: 'utf8', maxBuffer: 1e8 }).trim() }
  show(sha, path) { return execFileSync('git', ['-C', this.origin, 'show', sha + ':' + path], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) }
  mask(value) { if (value.length > 7 && !this.masks.includes(value)) this.masks.push(value) }
  resetHosts() { copyFileSync(join(work, 'hosts.base'), join(work, 'hosts')) }

  // 1Password
  op(args, data, env) {
    const token = env?.OP_SERVICE_ACCOUNT_TOKEN
    const grants = token ? this.access[token] : undefined
    if (token && !grants) throw new Refused(1, '[ERROR] 2026/12/30 00:00:00 (401) Unauthorized: The service account token is invalid')
    args = args.flatMap(a => a === '--format=json' ? [] : [a]).filter((a, i, all) => a !== '--format' && all[i - 1] !== '--format')
    const vaultOf = (name, write) => {
      const vault = this.vaults.find(v => v.id === name || v.name === name)
      const grant = vault && grants?.find(g => g.startsWith(vault.name + ':'))
      if (!vault || (grants && !grant)) throw new Refused(1, `[ERROR] 2026/12/30 00:00:00 "${name}" isn't a vault in this account. Specify the vault with its ID or name.`)
      if (write && grants && !grant.includes('write_items')) throw new Refused(1, '[ERROR] 2026/12/30 00:00:00 (403) Forbidden: You do not have permission to perform this action')
      return vault
    }
    const find = (vault, key) => {
      const match = Object.values(this.items[vault.id]).filter(i => i.id === key || i.title === key)
      if (match.length !== 1) throw new Refused(1, `[ERROR] 2026/12/30 00:00:00 "${key}" isn't an item in the "${vault.name}" vault. Specify the item with its UUID, name, or domain.`)
      return match[0]
    }
    const value = flag => args[args.indexOf(flag) + 1]
    const [kind, action, key] = args
    if (kind === '--version') return '2.41.1'
    if (args.at(-1) === '--help') return this.run('op', args)
    if (kind === 'read') {
      const [, name, item, field] = /^op:\/\/([^/]+)\/([^/]+)\/([^?]+)/.exec(action) ?? []
      const found = readField(find(vaultOf(name), item), field)
      if (!found) throw new Refused(1, `[ERROR] 2026/12/30 00:00:00 could not read secret '${action}': item '${name}/${item}' does not have a field '${field}'`)
      return found
    }
    if (kind === 'vault' && action === 'get') return JSON.stringify(vaultOf(key))
    if (kind !== 'item') return super.op(args[0] === 'user' ? [...args, '--format=json'] : args, data, env)
    const vault = vaultOf(value('--vault'), ['create', 'edit', 'delete'].includes(action))
    const rows = this.items[vault.id]
    if (action === 'list') return JSON.stringify(Object.values(rows).map(({ fields: _, sections: __, ...row }) => row))
    if (action === 'get') return key === '-' ? super.op(['item', 'get', '-', '--vault', vault.id], data) : JSON.stringify(find(vault, key))
    if (args.includes('--category=ssh')) {
      const item = JSON.parse(super.op(args.map(a => a === vault.name ? vault.id : a), data, env))
      rows[item.id].fields.find(f => f.label === 'public key').value = readFileSync(join(work, 'recovery-key.pub'), 'utf8').trim()
      return JSON.stringify(rows[item.id])
    }
    if (action === 'create' && key !== '-') {
      const recipe = args.find(a => a.startsWith('--generate-password='))
      assert.equal(recipe, '--generate-password=32,letters,digits')
      data = { category: 'LOGIN', title: value('--title'), fields: [
        { id: 'username', type: 'STRING', purpose: 'USERNAME', label: 'username', value: args.find(a => a.startsWith('username=')).slice(9) },
        { id: 'password', type: 'CONCEALED', purpose: 'PASSWORD', label: 'password', value: hex(16) }] }
      args = ['item', 'create', '-', '--vault', vault.id]
    }
    if (action === 'edit' && !data) throw new Refused(1, '[ERROR] 2026/12/30 00:00:00 expected an item template')
    const out = JSON.parse(super.op(args.map(a => a === vault.name ? vault.id : a), data, env) || '{}')
    if (action === 'create') {
      // Real IDs are random, so a deleted item never shares one with a later item.
      const entry = rows[out.id]
      delete rows[out.id]
      Object.assign(entry, { id: Array.from(hex(26), c => 'abcdefghijklmnop'[parseInt(c, 16)]).join('').slice(0, 26), created_at: now(), vault: { id: vault.id, name: vault.name } })
      return JSON.stringify(rows[entry.id] = entry)
    }
    return JSON.stringify(out)
  }

  // GitHub, backed by a real bare repository
  addJob(file, name, inputs, skipped = false) {
    const id = super.addJob(file, name, inputs, skipped)
    const labels = { 'credentials.yml': ['verify'], 'preflight.yml': ['verify', 'recovery'], 'enrollment.yml': ['worker', 'distribution', 'iso'],
      'deploy.yml': ['deploy (deploy)', 'public-tunnel', 'cleanup'], 'backup-test.yml': ['local', 'drive'] }
    Object.assign(this.jobs[id - 1], { created_at: now(), head_sha: this.main(), name: file, jobs: labels[file].map((n, i) =>
      ({ id: id * 100 + i, name: 'homelab / ' + n, status: 'completed', conclusion: skipped ? 'skipped' : 'success', steps: [] })) })
    return id
  }
  main() { return this.git('rev-parse', 'main') }
  start(event, path, inputs, more = {}) {
    const run = { id: this.jobs.length + 1, inputs, event, head_branch: 'main', path, status: 'queued', conclusion: null, run_attempt: 1,
      actor: { login: this.repo.split('/')[0] }, head_sha: this.main(), created_at: now(), jobs: [], ...more }
    const names = title(run, this)
    Object.assign(run, { name: names.name, display_title: names.title })
    this.jobs.push(run)
    this.record(`run ${run.id} queued ${path} ${run.display_title} ${JSON.stringify(inputs)}`)
    this.save()
    this.queue = (this.queue ?? Promise.resolve()).then(async () => {
      run.status = 'in_progress'
      try { await execute(run, this) } catch (error) { run.conclusion = 'failure'; this.record('HARNESS ' + error.stack) }
      run.status = 'completed'
      this.record(`run ${run.id} completed ${run.conclusion}`)
      this.save()
    })
    return run.id
  }
  pushed(before) {
    const changed = this.git('diff', '--name-only', before, 'main').split('\n')
    if (changed.every(f => f.endsWith('.md'))) return
    return this.start('push', '.github/workflows/deploy.yml', {}, { before })
  }
  github(path, method, data, query = {}) {
    const at = (object, name, value) => ({ name, value, updated_at: this.times[name] ?? '2026-12-01T00:00:00Z', created_at: '2026-12-01T00:00:00Z' })
    const variables = path === 'actions/variables' || path.startsWith('actions/variables/') ? this.repoVars :
      /^environments\/(\w+)\/variables/.test(path) ? this.envs[path.split('/')[1]].variables : undefined
    if (variables) {
      const name = data?.name ?? path.split('/variables/')[1]
      if (method === 'POST' && name in variables) throw new Refused(409, 'Already exists - Variable already exists')
      if (method !== 'POST' && name && !(name in variables)) throw new Refused(404, 'Not Found')
      if (data) { variables[name] = data.value; this.times[name] = now(); return {} }
      if (name) return at(variables, name, variables[name])
      return { total_count: Object.keys(variables).length, variables: Object.entries(variables).map(([k, v]) => at(variables, k, v)) }
    }
    if (path === '') return { ...super.github(path, method, data), private: false }
    if (path.startsWith('commits/')) {
      const sha = this.git('rev-parse', path.slice(8))
      const parents = this.git('log', '-1', '--format=%P', sha).split(' ').filter(Boolean)
      return { sha, commit: { tree: { sha: this.git('rev-parse', sha + '^{tree}') } }, parents: parents.map(sha => ({ sha })),
        files: parents.length ? this.git('diff', '--name-only', parents[0], sha).split('\n').map(filename => ({ filename })) : [] }
    }
    if (path.startsWith('contents/')) {
      let content
      try { content = this.show(query.ref ?? 'main', path.slice(9)) } catch { throw new Refused(404, 'Not Found') }
      return { type: 'file', encoding: 'base64', content: Buffer.from(content).toString('base64') }
    }
    if (path === 'git/trees') {
      const env = { ...process.env, GIT_INDEX_FILE: join(work, 'index'), GIT_DIR: this.origin }
      const git = (args, input) => execFileSync('git', args, { env, input, encoding: 'utf8' }).trim()
      git(['read-tree', data.base_tree])
      for (const { path, mode, content } of data.tree) git(['update-index', '--add', '--cacheinfo', `${mode},${git(['hash-object', '-w', '--stdin'], content)},${path}`])
      return { sha: git(['write-tree']) }
    }
    if (path === 'git/commits') return { sha: this.commit(data.tree, data.message, data.parents) }
    if (path.startsWith('git/matching-refs/')) return this.git('for-each-ref', '--format=%(refname) %(objectname)', 'refs/' + path.slice(18)).split('\n')
      .filter(Boolean).map(row => ({ ref: row.split(' ')[0], object: { type: 'commit', sha: row.split(' ')[1] } }))
    if (path === 'git/refs') { this.git('update-ref', data.ref, data.sha); return { ref: data.ref, object: { sha: data.sha } } }
    if (path === 'pulls') {
      if (method === 'GET') return this.pulls.filter(p => p.state === 'open' && (!query.head || query.head.endsWith(':' + p.head.ref)))
      const pull = { number: this.pulls.length + 1, state: 'open', title: data.title, base: { ref: data.base },
        head: { ref: data.head, sha: this.git('rev-parse', data.head), repo: { full_name: this.repo } } }
      this.pulls.push(pull)
      return pull
    }
    const workflow = /^actions\/workflows\/([\w-]+\.yml|\d+)\/(dispatches|runs)$/.exec(path)
    if (workflow?.[2] === 'dispatches') return this.dispatch(workflow[1], data)
    if (workflow) return { workflow_runs: this.jobs.filter(j => j.path.endsWith('/' + workflow[1]) && (!query.event || j.event === query.event))
      .reverse().map(j => this.view(j)) }
    const run = /^actions\/runs\/(\d+)(?:\/attempts\/1)?(\/jobs|\/logs|\/cancel)?$/.exec(path)
    if (run) {
      const job = this.jobs[Number(run[1]) - 1]
      if (!job) throw new Refused(404, 'Not Found')
      if (run[2] === '/jobs') return { total_count: job.jobs.length, jobs: job.jobs.map(j => ({ run_id: job.id, started_at: job.created_at, completed_at: now(), html_url: '', ...j })) }
      return this.view(job)
    }
    if (/^actions\/workflows\/\d+$/.test(path)) return { id: 1, name: 'Deploy', state: 'active', path: '.github/workflows/deploy.yml' }
    if (path.endsWith('/enable')) return {}
    return super.github(path, method, data)
  }
  commit(tree, message, parents) {
    const who = { GIT_AUTHOR_NAME: 'owner', GIT_AUTHOR_EMAIL: 'owner@lab.test', GIT_COMMITTER_NAME: 'owner', GIT_COMMITTER_EMAIL: 'owner@lab.test' }
    return execFileSync('git', ['-C', this.origin, 'commit-tree', tree, '-m', message, ...parents.flatMap(p => ['-p', p])], { env: { ...process.env, ...who }, encoding: 'utf8' }).trim()
  }
  view({ jobs: _, inputs: __, before: ___, ...run }) {
    const url = `https://api.github.com/repos/${this.repo}/actions/runs/${run.id}`
    return { ...run, run_number: run.id, workflow_id: 1, updated_at: now(), run_started_at: run.created_at, url, jobs_url: url + '/jobs', logs_url: url + '/logs',
      html_url: `https://github.com/${this.repo}/actions/runs/${run.id}`, head_commit: { id: run.head_sha, message: run.display_title }, repository: { full_name: this.repo } }
  }
  dispatch(file, { ref, inputs }) {
    const path = '.github/workflows/' + file
    const schema = parse(this.show('main', path)).on.workflow_dispatch.inputs ?? {}
    const unknown = Object.keys(inputs).filter(k => !(k in schema))
    if (ref !== 'main' || unknown.length) throw new Refused(422, 'Unexpected inputs provided: ' + JSON.stringify(unknown))
    const missing = Object.entries(schema).find(([k, f]) => f.required && f.default === undefined && !inputs[k])
    if (missing) throw new Refused(422, `Required input '${missing[0]}' not provided`)
    // Proven elsewhere against real or offline providers. Give the CLI their receipts only.
    if (['credentials.yml', 'preflight.yml', 'backup-test.yml'].includes(file) || inputs.live_test === 'true') {
      const labels = { 'credentials.yml': 'Credential check', 'preflight.yml': 'Enrollment preflight', 'deploy.yml': 'Live trial', 'backup-test.yml': 'Backup rehearsal' }
      const id = this.addJob(file, labels[file] + ' ' + inputs.receipt, inputs)
      if (file === 'preflight.yml') this.addJob('enrollment.yml', 'Enrollment ISO ' + inputs.receipt, inputs)
      return { workflow_run_id: id }
    }
    return { workflow_run_id: this.start('workflow_dispatch', path, inputs) }
  }
  jobLog(id) {
    const row = this.jobs.flatMap(j => j.jobs ?? []).find(j => j.id === id)
    if (!row) throw new Refused(404, 'Not Found')
    const dir = join(work, 'runs', String(Math.floor(id / 100)), row.name.replace(/[/:]/g, ''))
    const order = file => Number(file.split('/').at(-1).split('_')[0])
    return walk(dir).sort((a, b) => order(a) - order(b)).map(file => this.masked(readFileSync(file, 'utf8'))).join('')
  }
  masked(content) {
    for (const value of this.masks) content = content.replaceAll(value, '***')
    return content.replace(/^(?=.)/gm, now() + ' ')
  }
  logArchive(id) {
    const dir = join(work, 'runs', String(id)), copy = join(work, 'archive')
    rmSync(copy, { recursive: true, force: true })
    if (existsSync(dir)) cpSync(dir, copy, { recursive: true }); else mkdirSync(copy)
    for (const file of walk(copy)) writeFileSync(file, this.masked(readFileSync(file, 'utf8')))
    execFileSync('python3', ['-c', 'import shutil,sys;shutil.make_archive(sys.argv[1],"zip",sys.argv[1])', copy])
    return readFileSync(copy + '.zip')
  }

  // Cloudflare
  cf(args, env) {
    const value = flag => args[args.indexOf(flag) + 1]
    if (args[0] === 'r2' && args[1] === 'objects') {
      const root = join(work, 'r2', value('--bucket-name'))
      if (args[2] === 'get') return readFileSync(join(root, args[3]), 'utf8')
      const prefix = value('--prefix')
      return walk(root).map(f => ({ key: relative(root, f), size: statSync(f).size })).filter(o => o.key.startsWith(prefix))
    }
    return super.cf(args, env)
  }
  dns(path, method, data, query) {
    const match = /^\/client\/v4\/zones\/(\w+)\/dns_records\/?(\w+)?$/.exec(path)
    if (match?.[1] !== zone) throw new Refused(403, 'Authentication error')
    const id = match[2]
    if (id) this.records = this.records.filter(r => r.id !== id)
    if (method === 'GET') {
      const rows = this.records.filter(r => (!query['name.exact'] || r.name === query['name.exact']) &&
        (!query['comment.exact'] || r.comment === query['comment.exact']) && (!query.type || r.type === query.type))
      return { success: true, result: rows, result_info: { page: 1, total_pages: 1, count: rows.length } }
    }
    if (data) this.records.push({ ...data, id: id ?? hex(16) })
    this.publishNames()
    return { success: true, result: method === 'DELETE' ? { id } : this.records.at(-1) }
  }
  publishNames() {
    const names = ['api.github.com', 'api.cloudflare.com', 'api.tailscale.com', 'tailscale.com', ...this.published ? ['enroll.' + domain] : []]
    // The PBS container has its own address, as the backup dashboard does in a real lab.
    const lines = [...names.map(n => gateway + ' ' + n), '10.99.0.2 backup.' + domain]
    for (const r of this.records) {
      const address = r.type === 'CNAME' ? this.records.find(a => a.name === r.content)?.content : r.content
      if (address) lines.push(address + ' ' + r.name)
    }
    writeFileSync(join(work, 'names'), lines.join('\n') + '\n')
    execFileSync('sudo', ['pkill', '-HUP', '-F', join(work, 'dnsmasq.pid')])
  }
  async wrangler(args) {
    const value = flag => args[args.indexOf(flag) + 1]
    if (args[0] === 'r2') {
      const [, kind, action, key] = args
      assert.equal(kind, 'object')
      assert.ok(args.includes('--remote'), 'Wrangler would have used local storage')
      const file = join(work, 'r2', key)
      if (action === 'put') { mkdirSync(dirname(file), { recursive: true }); copyFileSync(value('--file'), file) }
      else if (action === 'delete') rmSync(file, { force: true })
      else throw Error('Unexpected wrangler r2 ' + action)
      return 'Upload complete.'
    }
    assert.equal(args[0], 'deploy')
    const file = value('--config')
    const config = JSON.parse(readFileSync(file, 'utf8')), secrets = JSON.parse(readFileSync(value('--secrets-file'), 'utf8'))
    const { outputFiles } = await build({ entryPoints: [join(dirname(file), config.main)], bundle: true, format: 'esm', write: false,
      external: ['cloudflare:workers'], loader: { '.sh': 'text' } })
    this.published = { config, secrets, script: outputFiles[0].text }
    this.worker = true
    await this.serve()
    this.save()
    this.publishNames()
    return 'Deployed ' + config.name
  }
  async serve() {
    if (!this.published) return
    const { config, secrets, script } = this.published
    const options = convertV4MiniflareOptions({
      modules: true, script, compatibilityDate: config.compatibility_date, host: '127.0.0.1', port: 0, cf: {}, logRequests: false,
      durableObjects: { STORE: { className: config.durable_objects.bindings[0].class_name, useSQLite: true } },
      bindings: { ...config.vars, ...secrets }, resourcePersistencePath: join(work, 'worker'),
      ...(config.send_email && { email: { send_email: config.send_email } }),
      outboundService: async request => {
        const url = new URL(request.url)
        const reply = await this.reply(url.hostname, url, request.method, request.headers, Buffer.from(await request.arrayBuffer()), '')
        return new Response(reply.body, { status: reply.status ?? 200, headers: reply.headers })
      },
    })
    if (this.mf) await this.mf.setOptions(options); else this.mf = new Miniflare(options)
    await this.mf.ready
    clearInterval(this.cron)
    if (config.triggers.crons.length) this.cron = setInterval(async () => {
      try { await (await this.mf.getWorker()).scheduled({ cron: config.triggers.crons[0] }) } catch (error) { this.record('HARNESS cron ' + error.stack) }
    }, 300_000)
  }

  // Every provider name resolves to this one listener.
  async reply(host, url, method, headers, body, remote) {
    const respond = (value, status = 200) => ({ status, body: JSON.stringify(value), headers: { 'Content-Type': 'application/json' } })
    const bearer = headers.get('authorization')?.replace(/^(?:Bearer|token) /i, '')
    const type = headers.get('content-type') ?? ''
    const query = Object.fromEntries(url.searchParams)
    const data = () => body.length ? type.includes('json') && !type.includes('hujson') ? JSON.parse(body) : body.toString() : undefined
    try {
      if (host === 'enroll.' + domain) {
        const response = await this.mf.dispatchFetch(url.href, { method, headers, body: body.length ? body : undefined, redirect: 'manual' })
        let content = Buffer.from(await response.arrayBuffer())
        // The only change to what a machine downloads: trust the private test CA first.
        if (url.pathname.startsWith('/first-boot/') && response.ok) content = trust(content.toString())
        return { status: response.status, headers: Object.fromEntries(response.headers), body: content }
      }
      if (host.endsWith('.r2.cloudflarestorage.com')) return this.s3(host, url, method, headers, body)
      if (host === 'tailscale.com' && url.pathname === '/install.sh') return { body: readFileSync(new URL('tailscale.sh', import.meta.url), 'utf8')
        .replace('__KEY__', readFileSync(join(work, 'runner-key.pub'), 'utf8').trim()) }
      if (host === 'api.github.com') {
        const owner = bearer === 'fixture-gh' || bearer === 'fixture-actions'
        if (!owner && bearer !== this.field('github', 'actions-token')) throw new Refused(401, 'Bad credentials')
        const path = url.pathname.startsWith('/repos/') ? url.pathname.split('/').slice(4).join('/') : url.pathname
        const job = /^actions\/jobs\/(\d+)\/logs$/.exec(path)
        if (job) return { body: this.jobLog(Number(job[1])), headers: { 'Content-Type': 'text/plain' } }
        if (path.endsWith('/logs')) return { body: this.logArchive(path.split('/')[2]), headers: { 'Content-Type': 'application/zip' } }
        const reply = respond(this.github(path, method, data(), query))
        if (path === '/user') reply.headers['X-OAuth-Scopes'] = 'repo, workflow'
        this.save()
        return reply
      }
      if (host === 'api.cloudflare.com') {
        if (bearer !== this.field('cloudflare', 'api-token')) throw new Refused(403, 'Authentication error')
        const reply = respond(this.dns(url.pathname, method, data(), query))
        this.save()
        return reply
      }
      if (host === 'api.tailscale.com') {
        const reply = this.tailnet(url.pathname, method, data(), bearer, remote)
        this.save()
        if (reply) return respond(reply)
      }
      throw Error('No stand-in for ' + method + ' ' + url.href.split('?')[0])
    } catch (error) {
      if (!(error instanceof Refused)) this.record('HARNESS ' + method + ' ' + host + url.pathname + ' ' + error.stack)
      return respond(host === 'api.cloudflare.com' ? { success: false, errors: [{ code: 10000, message: error.message }] } : { message: error.message }, error.status ?? 500)
    }
  }
  field(item, name) { return readField(this.item(0, item), name) }
  tailnet(path, method, data, bearer, remote) {
    if (path === '/api/v2/oauth/token') {
      const form = new URLSearchParams(data)
      if (!['tailscale', 'dashboards'].some(item => ['client-id', 'client-secret'].every(name => form.get(name.replace('-', '_')) === this.field(item, name))))
        throw new Refused(401, 'API token invalid')
      return { access_token: 'fixture-tailnet' }
    }
    if (path === '/api/v2/tailnet/-/keys' && bearer === 'fixture-tailnet') {
      const key = 'tskey-auth-' + hex(24)
      this.authkeys[key] = data.capabilities.devices.create
      return { id: 'k' + hex(4), key, expires: new Date(Date.now() + data.expirySeconds * 1000).toISOString() }
    }
    if (path.startsWith('/api/v2/device/') && bearer === 'fixture-tailnet') {
      const device = this.devices[path.split('/').at(-1)]
      if (!device) throw new Refused(404, 'no such device')
      return device
    }
    // Used only by the stand-in client in tailscale.sh.
    if (path === '/rehearsal/up') {
      const grant = this.authkeys[data.key]
      if (!grant) throw new Refused(401, 'invalid key: unable to validate API key')
      if (!grant.reusable) delete this.authkeys[data.key]
      const id = 'n' + hex(6) + 'CNTRL', address = '100.64.0.' + (11 + Object.keys(this.devices).length)
      this.devices[id] = { id: String(Object.keys(this.devices).length + 1), nodeId: id, name: data.hostname + '.lab.ts.net', hostname: data.hostname,
        addresses: [address], tags: grant.tags, keyExpiryDisabled: true, expires: '0001-01-01T00:00:00Z' }
      execFileSync('sudo', ['ip', 'route', 'replace', address + '/32', 'via', remote])
      return this.devices[id]
    }
    if (path === '/rehearsal/hostname') {
      const device = this.devices[data.id]
      return Object.assign(device, { hostname: data.hostname, name: data.hostname + '.lab.ts.net' })
    }
  }
  s3(host, url, method, headers, body) {
    const key = decodeURIComponent(url.pathname.slice(1))
    const bucket = host.split('.')[0] === account ? '' : host.split('.')[0]
    if (!headers.get('authorization')?.includes('Credential=' + this.field('terraform', 'access-key-id') + '/'))
      return { status: 403, body: '<Error><Code>InvalidAccessKeyId</Code></Error>' }
    const path = join(work, 'r2', bucket, key), xml = { 'Content-Type': 'application/xml' }
    if (url.searchParams.has('list-type') || (bucket ? !key : !key.includes('/'))) {
      const root = join(work, 'r2', bucket || key), prefix = url.searchParams.get('prefix') ?? ''
      const rows = walk(root).map(f => relative(root, f)).filter(k => k.startsWith(prefix))
      return { headers: xml, body: `<?xml version="1.0"?><ListBucketResult><KeyCount>${rows.length}</KeyCount><IsTruncated>false</IsTruncated>` +
        rows.map(k => `<Contents><Key>${k}</Key><Size>1</Size></Contents>`).join('') + '</ListBucketResult>' }
    }
    const exists = existsSync(path)
    const etag = content => '"' + createHash('md5').update(content).digest('hex') + '"'
    if (method === 'PUT') {
      if (headers.get('if-none-match') === '*' && exists) return { status: 412, headers: xml, body: '<Error><Code>PreconditionFailed</Code></Error>' }
      if (headers.get('content-encoding')?.includes('aws-chunked') || headers.get('x-amz-content-sha256')?.startsWith('STREAMING')) body = unchunk(body)
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, body)
      return { headers: { ETag: etag(body) }, body: '' }
    }
    if (method === 'DELETE') { rmSync(path, { force: true }); return { status: 204, body: undefined } }
    if (!exists) return { status: 404, headers: xml, body: '<Error><Code>NoSuchKey</Code></Error>' }
    const content = readFileSync(path)
    return { headers: { ETag: etag(content), 'Content-Type': 'application/json' }, body: content }
  }
}

function unchunk(body) {
  const parts = []
  for (let at = 0; ;) {
    const end = body.indexOf('\r\n', at), size = parseInt(body.subarray(at, end).toString(), 16)
    if (!size) return Buffer.concat(parts)
    parts.push(body.subarray(end + 2, end + 2 + size))
    at = end + 4 + size
  }
}
function walk(dir) { return existsSync(dir) ? readdirSync(dir, { recursive: true, withFileTypes: true }).filter(e => e.isFile()).map(e => join(e.parentPath, e.name)) : [] }
function trust(script) {
  const [first, ...rest] = script.split('\n')
  return [first, "cat > /usr/local/share/ca-certificates/full-rehearsal.crt <<'CA'", readFileSync(join(work, 'ca.pem'), 'utf8').trim(), 'CA',
    'update-ca-certificates >/dev/null', ...rest].join('\n')
}

const lab = new Lab()
const commands = {
  // The state homelab init leaves behind, through the CLI's own setup code.
  async seed() {
    if (lab.vaults.length) return 'already seeded'
    await lab.execute()
    lab.save()
    return lab.output.at(-1)
  },
  push: ([before]) => lab.pushed(before),
  merge([number]) {
    const pull = lab.pulls[number - 1], before = lab.main()
    const tree = lab.git('merge-tree', '--write-tree', 'main', pull.head.sha)
    lab.git('update-ref', 'refs/heads/main', lab.commit(tree, pull.title, [before, pull.head.sha]))
    pull.state = 'closed'
    return lab.pushed(before)
  },
  // Until a change is merged. Setup needs the first host on main before any deployment exists.
  accept([number]) {
    const start = lab.start
    lab.start = () => 'not started'
    try { return commands.merge([number]) } finally { lab.start = start }
  },
  runs: () => lab.jobs.filter(j => j.name !== undefined).map(j => [j.id, j.status, j.conclusion, j.path.split('/').at(-1), j.event, j.display_title].join('\t')).join('\n'),
  run: ([id]) => JSON.stringify(lab.jobs[id - 1]),
  get: ([key]) => JSON.stringify(lab[key], null, 2),
  field: ([item, name]) => lab.field(item, name),
  async cron() { await (await lab.mf.getWorker()).scheduled({ cron: '*/5 * * * *' }); return 'ticked' },
}

http(async (req, res) => {
  const { name, args, data, env } = await json(req)
  let reply
  try {
    const input = data && /^\s*[[{]/.test(data) ? JSON.parse(data) : data || undefined
    const out = name === 'provider' ? await commands[args[0]](args.slice(1)) : name === 'wrangler' ? await lab.wrangler(args) :
      name === 'op' ? lab.op(args, input, env) : name === 'cf' ? args.join(' ') === 'auth whoami' ? '{"authenticated":true,"tokenValid":true}' : lab.cf(args, env) :
      lab.run(name, args, { data: input, env })
    reply = { code: 0, out: typeof out === 'string' ? out : JSON.stringify(out) ?? '' }
    lab.save()
  } catch (error) {
    if (!(error instanceof Refused)) lab.record('HARNESS ' + name + ' ' + args.slice(0, 3).join(' ') + ' ' + error.stack)
    reply = { code: 1, err: error.message }
  }
  res.end(JSON.stringify(reply))
}).listen(join(work, 'tools.sock'))

https({ key: readFileSync(join(work, 'tls.key')), cert: readFileSync(join(work, 'tls.pem')) }, async (req, res) => {
  const { host } = req.headers, headers = new Headers()
  for (const [k, v] of Object.entries(req.headers)) if (!['connection', 'transfer-encoding', 'expect', 'keep-alive', 'upgrade'].includes(k)) headers.set(k, String(v))
  const reply = await lab.reply(host, new URL('https://' + host + req.url), req.method, headers, await buffer(req), req.socket.remoteAddress)
  const out = { ...reply.headers }
  for (const name of Object.keys(out)) if (/^(content-length|content-encoding|transfer-encoding)$/i.test(name)) delete out[name]
  if (reply.body !== undefined) out['Content-Length'] = Buffer.byteLength(reply.body)
  if (process.env.FULL_TRACE) lab.record(`${reply.status ?? 200} ${req.method} ${host}${req.url.split('?')[0]}`)
  res.writeHead(reply.status ?? 200, out)
  res.end(req.method === 'HEAD' ? undefined : reply.body)
}).listen(443, gateway)

await lab.serve()
lab.publishNames()
lab.record('ready')
