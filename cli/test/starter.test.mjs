import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { parse } from 'yaml'
import { starter } from '../dist/setup/create.mjs'

const { revision, files } = starter()
const workflow = name => '.github/workflows/' + name + '.yml'
const names = ['backup-test', 'capacity', 'credentials', 'deploy', 'enrollment', 'inventory', 'maintenance',
  'power', 'preflight', 'proposal', 'restore', 'staging', 'staging-cleanup']
const dispatched = ['backup-test', 'credentials', 'deploy', 'enrollment', 'power', 'preflight', 'restore', 'staging']

test('the starter contains only neutral configuration and production entry points', () => {
  assert.deepEqual(Object.keys(files).sort(), ['README.md', 'config/domain', 'config/tunnels.json',
    'hosts.json', 'terraform/placement.tf', ...names.map(workflow)].sort())
  assert.deepEqual(JSON.parse(files['hosts.json']), {})
  assert.equal(files['config/domain'], 'lab.invalid\n')
  assert.deepEqual(Object.keys(JSON.parse(files['config/tunnels.json'])), ['trial'])
  assert.match(files['terraform/placement.tf'], /management\s+= null\s+backup\s+= null/)
  for (const data of Object.values(files)) assert.doesNotMatch(data, /skaria\.cloud|github_pat_|ssh-ed25519|BEGIN .*PRIVATE KEY/i)
})

test('caller contracts pin one commit, preserve receipts and forward only declared environment secrets', () => {
  assert.match(revision, /^[0-9a-f]{40}$/)
  for (const name of names) {
    const path = workflow(name)
    const called = parse(readFileSync(new URL('../../' + path, import.meta.url), 'utf8'))
    const wrapper = parse(files[path])
    assert.equal(wrapper.name, called.name)
    assert.equal(wrapper['run-name'], called['run-name'])
    assert.deepEqual(Object.keys(wrapper.jobs), ['homelab'])
    const job = wrapper.jobs.homelab
    assert.equal(job.name, 'homelab')
    assert.equal(job.uses, 'Skarian/homelab/' + path + '@' + revision)
    assert.equal(wrapper.concurrency, undefined, 'concurrency remains in the called workflow')
    assert.equal(wrapper.on.workflow_call, undefined)
    if (name === 'deploy') {
      assert.doesNotMatch(job.if, /check_dispatch/)
      assert.match(job.with.check_dispatch, /inputs\.check_dispatch/)
      for (const child of Object.values(called.jobs)) assert.match(child.if, /!inputs\.check_dispatch/)
    }
    for (const event of ['push', 'schedule', 'workflow_run']) assert.deepEqual(wrapper.on[event], called.on[event])
    const dispatch = structuredClone(called.on.workflow_dispatch)
    if (name === 'enrollment') delete dispatch.inputs.publish
    assert.deepEqual(wrapper.on.workflow_dispatch, dispatch)
    assert.deepEqual(Object.keys(job.with ?? {}), Object.keys(called.on.workflow_call.inputs ?? {}))
    for (const [input, value] of Object.entries(job.with ?? {}))
      assert.ok(value.includes('inputs.' + input), name + ' ' + input)
    if (name === 'staging') assert.equal(job.with.minutes, "$" + "{{ fromJSON(inputs.minutes || '300') }}")
    if (dispatched.includes(name)) {
      assert.deepEqual(wrapper.on.workflow_dispatch.inputs.command,
        { description: 'Public ID of the homelab command that started this run', type: 'string', default: '' })
      assert.match(job.with.command, /^\$\{\{ inputs\.command\b/)
      assert.equal(called.env.HOMELAB_COMMAND, '$' + '{{ inputs.command }}')
      assert.doesNotMatch(called['run-name'] ?? '', /command/)
    }
    assert.ok(Object.keys(dispatch?.inputs ?? {}).length <= 10, name + ' exceeds the dispatch input limit')
    if (wrapper.on.pull_request) {
      assert.ok(['inventory', 'proposal'].includes(name))
      assert.equal(job.secrets, undefined)
      assert.deepEqual(wrapper.permissions, { contents: 'read' })
    }
    assert.deepEqual(Object.keys(job.secrets ?? {}), Object.keys(called.on.workflow_call.secrets ?? {}))
    const allowed = name === 'credentials' ? ['OP_SERVICE_ACCOUNT_TOKEN', 'STAGING_VAULT_TOKEN'] :
      name.startsWith('staging') ? ['STAGING_VAULT_TOKEN', 'STAGING_DENIED_FILE'] :
        ['enrollment', 'inventory', 'proposal'].includes(name) ? [] : ['OP_SERVICE_ACCOUNT_TOKEN']
    assert.deepEqual(Object.keys(job.secrets ?? {}).sort(), allowed.sort())
    for (const key of allowed) assert.equal(job.secrets[key], '$' + '{{ secrets.' + key + ' }}')
    for (const [id, child] of Object.entries(called.jobs)) {
      if (id === 'publish' && name === 'enrollment') {
        assert.match(child.if, /github.repository == 'Skarian\/homelab'/)
        continue
      }
      const uses = child.steps.map(step => step.uses ?? '')
      assert.equal(uses.some(u => u.startsWith('./')), false, 'local actions must resolve from the pinned automation')
      const checkout = uses.findIndex(u => u.startsWith('actions/checkout@'))
      assert.ok(checkout >= 0 && uses.indexOf('$/.github/actions/assemble') > checkout,
        name + ' ' + id + ' must assemble after the caller checkout')
      const sparse = child.steps[checkout].with?.['sparse-checkout']
      if (sparse) assert.match(sparse, /^\/?\.github\/workflows\/?$/m, name + ' must fetch the pinned callers during checkout')
      if (/secrets[.[]/.test(JSON.stringify(child))) assert.ok(child.environment, name + ' ' + id)
      for (const [scope, grant] of Object.entries(child.permissions ?? called.permissions)) {
        assert.ok(wrapper.permissions[scope] === grant || wrapper.permissions[scope] === 'write', name + ' ' + scope)
      }
    }
  }
})
