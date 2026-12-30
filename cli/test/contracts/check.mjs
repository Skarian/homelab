// Independent of the wizard and its mock response builders. Verify the serialized
// request before allowing the fake to reply. Report field names, never values.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import Ajv from 'ajv'
import { parse } from 'yaml'
import { parse as hujson } from 'jsonc-parser'
import snapshot from './requests.json' with { type: 'json' }

const bodies = new Ajv({ strict: true, strictTypes: false })
const queries = new Ajv({ coerceTypes: true, strict: true, strictTypes: false })
const providers = {}
const workflows = new Map()
for (const [provider, spec] of Object.entries(snapshot)) {
  providers[provider] = Object.entries(spec.routes).map(([route, rule]) => ({
    route,
    pattern: new RegExp('^' + route.replace(/\{(\w+)\}/g, '(?<$1>[^/]+)') + '$'),
    path: rule.path && queries.compile({ type: 'object', properties: rule.path }),
    query: queries.compile({ type: 'object', properties: rule.query ?? {}, required: rule.required ?? [], additionalProperties: false }),
    body: rule.body && bodies.compile(rule.body),
  }))
}

function valid(validator, value, context) {
  if (validator(value)) return
  const [error] = validator.errors
  assert.fail(context + ' ' + error.instancePath + ' ' + error.message +
    (error.params.additionalProperty ? ' (' + error.params.additionalProperty + ')' : ''))
}

export function checkRequest(provider, method, path, data) {
  const { pathname, searchParams, hash, origin } = new URL(path, 'https://offline.test')
  assert.ok(!hash && origin === 'https://offline.test', 'Expected a relative API route')
  // Git references and repository file names can contain slashes.
  const matched = pathname.replace(/(\/(?:git\/(?:matching-refs|refs)|contents)\/)(.+)$/, (_, prefix, ref) => prefix + encodeURIComponent(ref))
  const route = providers[provider].find(entry => entry.pattern.test(method + ' ' + matched))
  assert.ok(route, 'Undeclared ' + provider + ' operation ' + method + ' ' + pathname)
  if (route.path) {
    const values = route.pattern.exec(method + ' ' + matched).groups
    for (const [name, value] of Object.entries(values)) values[name] = decodeURIComponent(value)
    valid(route.path, values, route.route + ' path')
  }
  const query = Object.fromEntries(searchParams)
  assert.equal(Object.keys(query).length, searchParams.size, 'Repeated query parameter')
  valid(route.query, query, route.route + ' query')
  if (route.body) valid(route.body, data, route.route + ' body')
  else assert.ok(data === undefined, route.route + ' has no request body')

  // Some constraints are only in the provider's prose or specific to this lab.
  if (provider === 'tailscale' && method === 'POST' && pathname.endsWith('/keys')) {
    if (data.capabilities) {
      assert.deepEqual(data, { expirySeconds: 90 * 86400, capabilities: {
        devices: { create: { reusable: false, preauthorized: true, ephemeral: false, tags: ['tag:homelab'] } },
      } })
    } else trust(data)
  }
  if (provider === 'github' && pathname.endsWith('/dispatches')) {
    assert.equal(data.ref, 'main')
    dispatch(pathname.split('/').at(-2), data.inputs)
  }
  if (provider === 'github' && method === 'PUT' && pathname.includes('/environments/') && !pathname.includes('/secrets/'))
    assert.deepEqual(data.deployment_branch_policy, { protected_branches: false, custom_branch_policies: true })
  if (provider === 'drive') {
    assert.ok(query.fields || method === 'POST', 'Missing Drive field selection')
    if (method === 'POST') {
      assert.match(data.name, /^homelab-sentinel-[a-z0-9]{26}$/)
      assert.deepEqual(data.appProperties, { lab: data.name })
    }
  }
  return route.route
}

function dispatch(name, { command, ...inputs }) {
  assert.ok(['credentials.yml', 'deploy.yml', 'preflight.yml', 'backup-test.yml'].includes(name), 'Unexpected setup workflow')
  if (!workflows.has(name)) {
    const file = new URL('../../../.github/workflows/' + name, import.meta.url)
    workflows.set(name, parse(readFileSync(file, 'utf8')).on.workflow_dispatch.inputs)
  }
  const schema = workflows.get(name)
  assert.ok(Object.keys(inputs).length, 'Missing workflow inputs')
  // The skipped token test is the only dispatch outside GitHub.dispatch.
  if (inputs.check_dispatch !== 'true') assert.match(command, /^[a-f0-9]{12}$/)
  assert.deepEqual([schema.command?.type, schema.command?.default], ['string', ''], name + ' must accept an optional command ID')
  for (const field of Object.keys(inputs)) assert.ok(Object.hasOwn(schema, field), 'Unknown workflow input ' + field)
  for (const [field, spec] of Object.entries(schema)) {
    if (!Object.hasOwn(inputs, field)) {
      assert.ok(!spec.required, 'Missing workflow input ' + field)
      continue
    }
    const value = inputs[field]
    assert.equal(typeof value, 'string', 'Unexpected input type for ' + field)
    if (spec.type === 'boolean') assert.match(value, /^(true|false)$/)
    if (spec.type === 'choice') assert.ok(spec.options.includes(value), 'Invalid choice for ' + field)
  }
  if (name === 'preflight.yml' || name === 'backup-test.yml' || inputs.live_test) {
    const { receipt, ...flags } = inputs
    assert.match(receipt, /^[a-f0-9]{24}$/)
    assert.deepEqual(flags, name === 'preflight.yml' ? { check_recovery: 'true' } :
      name === 'backup-test.yml' ? { native: 'true', drive: 'true' } : { live_test: 'true' })
  } else if (name === 'deploy.yml' && inputs.activate_revision) {
    assert.deepEqual(Object.keys(inputs).sort(), ['activate_revision', 'reason'])
    assert.match(inputs.activate_revision, /^[a-f0-9]{40}$/)
    assert.match(inputs.reason, /^[a-f0-9]{24}$/)
  } else if (name === 'deploy.yml' && inputs.backup_setup) {
    assert.deepEqual(Object.keys(inputs).sort(), ['backup_setup', 'reason'])
    assert.ok(['verify', 'initialize'].includes(inputs.backup_setup), 'Recovering a fenced datastore is never automatic')
  } else if (name === 'deploy.yml' && !inputs.credential_rotation)
    assert.ok(inputs.check_dispatch === 'true' && inputs.trial === '', 'A test dispatch must skip every job')
}

function trust(key) {
  assert.match(key.description, /^[A-Za-z0-9 -]{1,50}$/)
  assert.ok(key.scopes?.length, 'Tailscale requires a scope for trust credentials')
  assert.ok(key.tags?.length, 'Tailscale auth_keys requires tags')
  assert.ok(key.tags.every(tag => /^tag:[a-z][a-z0-9-]*$/.test(tag)), 'Invalid Tailscale tag')
  if (key.keyType === 'federated') {
    assert.equal(key.issuer, 'https://token.actions.githubusercontent.com')
    assert.match(key.subject, /^repo:(?:[\w.-]+\/[\w.-]+|[\w.-]+@[1-9]\d*\/[\w.-]+@[1-9]\d*):environment:(production|staging)$/)
    assert.deepEqual(key.tags, [key.subject.endsWith(':production') ? 'tag:ci' : 'tag:backup-staging'])
    assert.deepEqual(key.scopes, ['auth_keys'])
  } else {
    assert.equal(key.keyType, 'client')
    assert.ok(!key.subject && !key.issuer, 'Unexpected federation fields on a client')
    if (key.description.startsWith('homelab-appliances-')) {
      assert.deepEqual(key.tags, ['tag:homelab-issuer'])
      assert.deepEqual(key.scopes, ['auth_keys'])
    } else {
      assert.match(key.description, /^homelab-enrollment-/)
      assert.deepEqual([...key.tags].sort(), ['tag:homelab', 'tag:homelab-test'])
      assert.deepEqual([...key.scopes].sort(), ['auth_keys', 'devices:core:read'])
    }
  }
}

// OAuth exchanges use form bodies and aren't part of the providers' REST schemas.
function oauth(host, path, { method, headers, data, bearer }) {
  assert.equal(method, 'POST')
  assert.match(headers?.['Content-Type'], /^application\/x-www-form-urlencoded/)
  assert.equal(typeof data, 'string')
  if (host === 'oauth2.googleapis.com' && path === '/tokeninfo') {
    assert.ok(bearer && !data, 'Send the access token in the Authorization header')
    return
  }
  const google = host === 'oauth2.googleapis.com'
  assert.equal(path, google ? '/token' : '/api/v2/oauth/token')
  const form = new URLSearchParams(data)
  assert.equal(form.get('grant_type'), google ? 'refresh_token' : 'client_credentials')
  assert.deepEqual([...form.keys()].sort(), ['client_id', 'client_secret', 'grant_type', ...(google ? ['refresh_token'] : [])])
  assert.ok([...form.values()].every(Boolean), 'Empty OAuth field')
}

export function checkHttp(host, path, options) {
  const { method = 'GET', data, bearer, headers } = options
  if (host === 'oauth2.googleapis.com' || (host === 'api.tailscale.com' && path === '/api/v2/oauth/token'))
    return oauth(host, path, options)
  if (host === 'acme-v02.api.letsencrypt.org') return assert.equal(method + ' ' + path, 'GET /directory')
  if (host.startsWith('enroll.') && path === '/status') {
    assert.equal(method, 'GET')
    assert.equal(headers.Accept, 'application/json')
    assert.match(headers.Authorization, /^Basic /)
    return
  }
  assert.ok(bearer, 'Missing provider authorization')
  if (host === 'api.tailscale.com') {
    assert.ok(path.startsWith('/api/v2/'))
    if (path.includes('/acl')) {
      assert.equal(headers.Accept, path.endsWith('/validate') ? 'application/json' : 'application/hujson')
      if (method === 'POST') {
        const errors = []
        hujson(data, errors, { allowTrailingComma: true })
        assert.deepEqual(errors, [])
        assert.equal(headers['Content-Type'], 'application/hujson')
        if (path.endsWith('/acl')) assert.match(headers['If-Match'], /^"[^"\s,]+"$/)
      }
    }
    if (method === 'PATCH' && path.endsWith('/settings')) assert.deepEqual(data, { httpsEnabled: true })
    if (method === 'POST' && path.endsWith('/preferences')) assert.deepEqual(data, { magicDNS: true })
    return checkRequest('tailscale', method, path.slice('/api/v2'.length), data)
  }
  if (host === 'api.github.com') {
    assert.equal(headers?.['X-GitHub-Api-Version'], '2026-03-10')
    return checkRequest('github', method, path, data)
  }
  if (host === 'api.cloudflare.com') {
    assert.ok(path.startsWith('/client/v4/'))
    return checkRequest('cloudflare', method, path.slice('/client/v4'.length), data)
  }
  if (host === 'www.googleapis.com') return checkRequest('drive', method, path, data)
  assert.ok(host.startsWith('enroll.') && method === 'GET' && path === '/hosts', 'Unexpected setup endpoint')
}
