// Only the release build needs Git and YAML. The installed CLI ships the result.
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { parse, stringify } from 'yaml'

const revision = execFileSync('git', ['rev-parse', '--verify', 'HEAD'], { encoding: 'utf8' }).trim()
if (!/^[0-9a-f]{40}$/.test(revision)) throw Error('Expected a Git commit for the Homelab automation.')
const read = name => readFileSync(new URL(name, import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const expr = code => '$' + '{{ ' + code + ' }}'

// Keep event names, dispatch forms and receipt titles in sync with the code being pinned.
// The jobs, concurrency groups, environment protections and actual token grants live upstream.
function caller(name) {
  const path = '.github/workflows/' + name + '.yml'
  const workflow = parse(read('../' + path))
  const { workflow_call: contract, pull_request, ...on } = workflow.on
  if (!contract) throw Error('Missing reusable workflow contract in ' + path)
  if (['proposal', 'inventory'].includes(name)) {
    on.pull_request = { branches: ['main'], paths: ['hosts.json', 'terraform/**', 'config/**', '.github/workflows/**'] }
  }
  if (name === 'enrollment') delete on.workflow_dispatch.inputs.publish
  const job = { name: 'homelab', uses: 'Skarian/homelab/' + path + '@' + revision }
  // Let the reusable workflow expand a dispatch check. Each of its jobs
  // must leave a skipped receipt for the CLI and the enrollment Worker.
  if (name === 'deploy') job.if = expr("github.event_name != 'push' || vars.LAB_ENABLED == 'true' || vars.LAB_TUNNELS == 'true' || vars.LAB_TUNNELS == 'plan'")
  if (name === 'maintenance') job.if = expr("github.event_name != 'schedule' || vars.LAB_ENABLED == 'true'")
  const fields = on.workflow_dispatch?.inputs ?? {}
  if (Object.keys(fields).length !== Object.keys(contract.inputs ?? {}).length) throw Error('Check inputs for ' + path)
  for (const [key, field] of Object.entries(fields)) {
    const type = field.type === 'choice' ? 'string' : field.type ?? 'string'
    const target = contract.inputs[key]
    if (target?.type !== type || target.default !== field.default || !!target.required !== !!field.required)
      throw Error('Check ' + path + ' workflow_call input ' + key)
    // Push and schedule events have no dispatch inputs. Supply typed defaults.
    const fallback = field.default ?? (type === 'boolean' ? false : type === 'number' ? 0 : '')
    const value = typeof fallback === 'string' ? "'" + fallback.replaceAll("'", "''") + "'" : fallback
    job.with ??= {}
    // GitHub passes dispatch numbers on as strings, which a number input refuses.
    job.with[key] = type === 'number' ? expr('fromJSON(inputs.' + key + " || '" + fallback + "')") : expr('inputs.' + key + (on.push || on.schedule ? ' || ' + value : ''))
  }
  for (const key of Object.keys(contract.secrets ?? {})) {
    job.secrets ??= {}
    job.secrets[key] = expr('secrets.' + key)
  }
  const permissions = {}
  for (const child of Object.values(workflow.jobs)) {
    for (const [scope, grant] of Object.entries(child.permissions ?? workflow.permissions)) {
      if (permissions[scope] !== 'write' && grant !== 'none') permissions[scope] = grant
    }
  }
  const wrapper = { name: workflow.name, 'run-name': workflow['run-name'], on, permissions, jobs: { homelab: job } }
  return [path, stringify(wrapper, { lineWidth: 0 })]
}

// Never take defaults from the maintainer's inventory, domain, placement or routes.
const files = {
  'README.md': read('starter/README.md'),
  'hosts.json': '{}\n',
  'config/domain': 'lab.invalid\n',
  'config/tunnels.json': JSON.stringify({ trial: { ingress: [
    { hostname: 'trial.{domain}', path: '^/$', service: 'http://127.0.0.1:8080' },
    { service: 'http_status:404' },
  ] } }, null, 2) + '\n',
  'terraform/placement.tf': read('starter/placement.tf'),
  ...Object.fromEntries([
    'backup-test', 'capacity', 'credentials', 'deploy', 'enrollment', 'inventory', 'maintenance',
    'power', 'preflight', 'proposal', 'restore', 'staging', 'staging-cleanup',
  ].map(caller)),
}
writeFileSync(new URL('dist/starter.json', import.meta.url), JSON.stringify({ revision, files }) + '\n')
