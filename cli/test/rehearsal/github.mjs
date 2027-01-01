import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { IO, Stop } from '../../dist/io.mjs'
import { Providers } from '../providers.mjs'

const name = 'homelab-config'
const repo = 'owner/' + name
const initial = 'a'.repeat(40), first = 'b'.repeat(40), tree = 'c'.repeat(40), proposed = 'd'.repeat(40)
const blob = content => createHash('sha1').update('blob ' + Buffer.byteLength(content) + '\0').update(content).digest('hex')
const immutable = 'repo:owner@61/homelab-config@172'

// The same protocol checks as the full provider rehearsal, with a second GitHub
// fixture for an account that owns no lab and has no local clone.
export class Standalone extends Providers {
  repo = repo
  branch = 'main'
  main = initial
  repoId = 172
  created = false
  scope = 'repo, workflow'
  actions = true
  calls = []
  requestLog = []
  checkout() { return IO.prototype.checkout.call(this) }
  ask(message, opts) {
    if (message.startsWith('Repository name under')) return opts.defaultValue
    return super.ask(message, opts)
  }
  terminal(tool, args) {
    assert.equal(tool, 'gh')
    assert.deepEqual(args, ['auth', 'refresh', '--hostname', 'github.com', '--scopes', 'workflow'])
    this.calls.push('scope')
    if (!this.denied) this.scope = 'workflow, repo'
  }
  run(tool, args, opts) {
    assert.notEqual(tool, 'git')
    if (args.at(-1) !== '--help') this.requestLog.push(tool)
    const out = super.run(tool, args, opts)
    if (tool === 'gh' && args.includes('--include')) {
      assert.equal(args.at(-1), '/user')
      return 'HTTP/2 200 OK\r\nX-Oauth-Scopes: ' + this.scope + '\r\n\r\n' + out
    }
    return out
  }
  info() {
    return { ...super.github('', 'GET'), private: false, fork: false, id: this.repoId, default_branch: this.branch,
      created_at: this.createdAt }
  }
  github(path, method, data) {
    this.calls.push(method + ' ' + path)
    if (path === '/user/repos') {
      if (method === 'GET') return this.created ? [this.info()] : []
      assert.deepEqual(data, { name, private: false, auto_init: true })
      assert.equal(this.created, false)
      this.created = true
      this.createdAt ??= new Date().toISOString()
      if (this.interrupt === 'create') throw new Stop('Lost creation response', 'provider')
      return this.info()
    }
    if (path === '') {
      if (method === 'PATCH') {
        assert.deepEqual(data, { default_branch: 'main' })
        this.branch = 'main'
      }
      return this.info()
    }
    if (path === 'actions/permissions') {
      if (data) {
        assert.deepEqual(data, { enabled: true, allowed_actions: 'all', sha_pinning_required: true })
        this.actions = true
      }
      return { enabled: this.actions, allowed_actions: 'all', sha_pinning_required: true }
    }
    if (path === 'actions/oidc/customization/sub') return this.policyOverride ??
      { use_default: true, use_immutable_subject: true, sub_claim_prefix: immutable }
    if (path === 'commits/' + this.branch || path === 'commits/main') {
      const sha = this.main
      return { sha, commit: { tree: { sha: sha === initial ? initial : tree } }, parents: sha === initial ? [] : [{ sha: initial }] }
    }
    if (path === 'contents/README.md' || path === 'contents/hosts.json') {
      const text = path.endsWith('README.md') ? this.readme ?? ('# ' + name + '\n') :
        this.sha ? JSON.stringify(this.inventory) : this.files['hosts.json']
      return { type: 'file', encoding: 'base64', content: Buffer.from(text).toString('base64') }
    }
    if (path.startsWith('git/trees/')) {
      const files = this.main === initial ? { 'README.md': '# ' + name + '\n' } : this.files
      return { sha: path.split('/').pop(), truncated: false,
        tree: Object.entries(files).map(([path, content]) => ({ path, type: 'blob', mode: '100644', sha: blob(content) })) }
    }
    if (path === 'git/trees') {
      if (this.interrupt === 'seed') throw new Stop('Interrupted before seed')
      if (data.base_tree) {
        assert.equal(data.base_tree, tree)
        assert.deepEqual(data.tree.map(x => x.path), ['hosts.json'])
        this.inventory = JSON.parse(data.tree[0].content)
      } else {
        this.files = Object.fromEntries(data.tree.map(item => [item.path, item.content]))
        if (this.race) this.main = proposed
      }
      return { sha: tree }
    }
    if (path === 'git/commits') return { sha: data.parents[0] === initial ? first : proposed,
      tree: { sha: data.tree }, parents: [{ sha: data.parents[0] }] }
    if (path.startsWith('git/matching-refs/')) return []
    if (path === 'git/refs') return { ref: data.ref, object: { sha: data.sha } }
    if (path === 'git/refs/heads/main') {
      assert.deepEqual(data, { sha: first, force: false })
      this.main = first
      if (this.interrupt === 'reply') throw new Stop('Lost reply')
      return { ref: 'refs/heads/main', object: { sha: first } }
    }
    if (path === 'pulls') return method === 'GET' ? [] :
      { number: 3, base: { ref: data.base }, head: { sha: proposed, repo: { full_name: repo }, ref: data.head } }
    const result = super.github(path, method, data)
    if (path.endsWith('/jobs')) for (const job of result.jobs) job.name = 'homelab / ' + job.name
    return result
  }
}
