import assert from 'node:assert/strict'
import { test } from 'node:test'
import { writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { addHost } from '../dist/setup/host.mjs'
import { Providers } from './providers.mjs'

const base = '1'.repeat(40), tree = '2'.repeat(40), head = '3'.repeat(40)
const branch = 'homelab-add-second'

function proposal(t, source = '{"first":{"generation":2,"alias":"alpha"}}\r\n') {
  const p = new Providers(t)
  const github = p.github.bind(p)
  const intended = source.trimEnd().slice(0, -1) + (source.trim() === '{}' ? '' : ',') +
    '\r\n  "second": { "generation": 1 }\r\n}\r\n'
  const local = join(p.cwd, 'hosts.json')
  writeFileSync(local, 'Private uncommitted changes')
  t.after(() => assert.equal(p.vaults.length, 0))
  const run = p.run.bind(p)
  p.run = async (name, args, ...rest) => {
    assert.equal(name, 'gh')
    const file = args.find(a => a.includes('contents/hosts.json'))
    if (file) {
      const ref = file.split('?ref=')[1]
      assert.ok([head, base].includes(ref))
      p.file = ref === base ? source : p.content
    }
    return run(name, args, ...rest)
  }
  p.github = (path, method, data) => {
    if (method === 'POST') p.writes.push(path)
    switch (path) {
      case 'commits/main': return { sha: p.moved ? '4'.repeat(40) : base, commit: { tree: { sha: base } } }
      case 'contents/hosts.json': return { type: 'file', encoding: 'base64', content: Buffer.from(p.file).toString('base64') }
      case 'git/matching-refs/heads/' + branch: return p.ref ? [p.ref] : []
      case 'commits/' + head: return { parents: [{ sha: base }], files: [{ filename: p.changed ?? 'hosts.json' }] }
      case 'git/trees':
        assert.deepEqual(data, { base_tree: base, tree: [{ path: 'hosts.json', type: 'blob', mode: '100644', content: intended }] })
        p.content = data.tree[0].content
        return { sha: tree }
      case 'git/commits':
        assert.deepEqual(data.parents, [base])
        assert.equal(data.tree, tree)
        return { sha: head }
      case 'git/refs':
        assert.deepEqual(data, { ref: 'refs/heads/' + branch, sha: head })
        p.ref = { ref: data.ref, object: { sha: head, type: 'commit' } }
        if (p.lostBranch) throw Error('lost branch reply')
        return p.ref
      case 'pulls':
        if (method === 'GET') return p.pull ? [p.pull] : []
        assert.equal(data.head, branch)
        assert.equal(data.base, 'main')
        p.pull = { number: 17, base: { ref: 'main' }, head: { repo: { full_name: p.repo }, ref: branch, sha: head } }
        if (p.lostPull) throw Error('lost PR reply')
        return p.pull
      default: return github(path, method, data)
    }
  }
  p.add = (name = 'second', args = {}) => addHost(p, name, args)
  p.local = () => readFileSync(local, 'utf8')
  return p
}

test('host add proposes exactly one generation-1 entry on main and leaves local edits and other hosts alone', async t => {
  for (const source of ['{}\r\n', undefined]) {
    const p = proposal(t, source)
    assert.equal((await p.add('second', { 'dry-run': true })).data.generation, 1)
    p.decline = 'Open this pull'
    await assert.rejects(p.add(), /Cancelled/)
    assert.deepEqual(p.writes, [])
    p.decline = undefined
    const result = await p.add()
    assert.equal(result.data.url, 'https://github.com/owner/homelab/pull/17')
    assert.deepEqual(JSON.parse(p.content).second, { generation: 1 })
    assert.deepEqual((await p.add()).data, result.data)
    assert.deepEqual(p.writes, ['git/trees', 'git/commits', 'git/refs', 'pulls'])
    assert.equal(p.local(), 'Private uncommitted changes')
  }
})

test('host add resumes after lost branch and PR responses, refusing foreign changes', async t => {
  const p = proposal(t)
  p.lostBranch = true
  await assert.rejects(p.add(), /lost branch reply/)
  p.changed = 'README.md'
  await assert.rejects(p.add(), /branch .* already exists/)
  assert.equal(p.writes.length, 3)
  p.changed = undefined
  p.lostPull = true
  await assert.rejects(p.add(), /lost PR reply/)
  assert.ok((await p.add()).data.url)
  p.content = '{"first":{"generation":3}}'
  await assert.rejects(p.add(), /branch .* already exists/)
  assert.deepEqual(p.writes, ['git/trees', 'git/commits', 'git/refs', 'pulls'])
})

test('host add rejects reserved names, aliases and a changed main, and skips existing hosts', async t => {
  const p = proposal(t)
  for (const name of ['home', 'enroll', 'management', 'backup', 'trial', 'name with spaces', '../etc', '-force'])
    await assert.rejects(p.add(name), /unique lowercase/)
  await assert.rejects(p.add('alpha'), /alias/)
  assert.equal((await p.add('first')).data.declared, true)
  const confirm = p.confirm.bind(p)
  p.confirm = async (...args) => {
    await confirm(...args)
    if (args[0].startsWith('Open this pull')) p.moved = true
  }
  await assert.rejects(p.add(), /main branch changed/)
  assert.deepEqual(p.writes, [])
})
