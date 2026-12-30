// Maintainer command only. CI uses the checked-in subset and never needs these
// downloads. Pass a directory of previously downloaded public documents to replay.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parse } from 'yaml'

const sources = {
  github: 'https://raw.githubusercontent.com/github/rest-api-description/main/descriptions/api.github.com/api.github.com.2026-03-10.json',
  cloudflare: 'https://raw.githubusercontent.com/cloudflare/api-schemas/main/openapi.json',
  tailscale: 'https://api.tailscale.com/api/v2?outputOpenapiSchema=true',
  drive: 'https://www.googleapis.com/discovery/v1/apis/drive/v3/rest',
}

const repo = '/repos/{owner}/{repo}'
const env = repo + '/environments/{environment_name}'
const account = '/accounts/{account_id}'
const net = '/tailnet/{tailnet}'
const routes = {
  github: {
    '/user': 'get', '/user/repos': 'get post', [repo]: 'get patch',
    [repo + '/actions/permissions']: 'get put', [repo + '/actions/oidc/customization/sub']: 'get',
    [repo + '/contents/{path}']: 'get', [repo + '/commits/{ref}']: 'get',
    [repo + '/git/trees/{tree_sha}']: 'get', [repo + '/git/refs/{ref}']: 'patch',
    [repo + '/actions/variables']: 'get post', [repo + '/actions/variables/{name}']: 'get patch',
    [repo + '/git/matching-refs/{ref}']: 'get', [repo + '/git/trees']: 'post',
    [repo + '/git/commits']: 'post', [repo + '/git/refs']: 'post', [repo + '/pulls']: 'get post',
    [repo + '/actions/secrets']: 'get', [repo + '/environments']: 'get',
    [env]: 'get put', [env + '/deployment-branch-policies']: 'get post',
    [env + '/variables']: 'get post', [env + '/variables/{name}']: 'get patch',
    [env + '/secrets']: 'get', [env + '/secrets/public-key']: 'get', [env + '/secrets/{secret_name}']: 'get put',
    [repo + '/actions/workflows/{workflow_id}']: 'get',
    [repo + '/actions/workflows/{workflow_id}/enable']: 'put',
    [repo + '/actions/workflows/{workflow_id}/dispatches']: 'post',
    [repo + '/actions/workflows/{workflow_id}/runs']: 'get',
    [repo + '/actions/runs/{run_id}']: 'get', [repo + '/actions/runs/{run_id}/jobs']: 'get',
    [repo + '/actions/runs/{run_id}/attempts/{attempt_number}']: 'get',
    [repo + '/actions/runs/{run_id}/attempts/{attempt_number}/jobs']: 'get',
  },
  cloudflare: {
    '/user': 'get', '/zones': 'get', '/zones/{zone_id}/dns_records': 'get post',
    [account + '/tokens']: 'get post', [account + '/tokens/permission_groups']: 'get',
    [account + '/tokens/{token_id}']: 'get delete', [account + '/r2/buckets']: 'get post',
    [account + '/r2/buckets/{bucket_name}']: 'get', [account + '/cfd_tunnel']: 'get',
    [account + '/cfd_tunnel/{tunnel_id}/configurations']: 'get',
    [account + '/workers/scripts-search']: 'get', [account + '/workers/scripts']: 'get',
  },
  tailscale: {
    '/device/{deviceId}': 'get', [net + '/acl']: 'get post', [net + '/acl/validate']: 'post',
    [net + '/settings']: 'get patch', [net + '/dns/preferences']: 'get post', [net + '/keys']: 'get post',
    [net + '/keys/{keyId}']: 'get delete', [net + '/services']: 'get',
    [net + '/services/{serviceName}']: 'get put',
  },
}

// Keep writable fields and validation keywords. Discard documentation, examples,
// SDK extensions and responses. Reject unknown fields even on permissive APIs.
function deref(doc, value) {
  return value?.$ref ? value.$ref.slice(2).split('/').reduce((item, key) => item[key], doc) : value
}

function project(doc, input) {
  const s = deref(doc, input)
  assert.ok(s && !s.$ref, 'Missing or chained reference ' + input?.$ref)
  const result = {}
  for (const key of ['type', 'enum', 'minimum', 'maximum', 'maxLength', 'minLength', 'minItems',
    'maxItems', 'maxProperties', 'pattern']) {
    if (Object.hasOwn(s, key)) result[key] = s[key]
  }
  if (s.items) result.items = project(doc, s.items)
  for (const k of ['oneOf', 'anyOf']) if (s[k]) result[k] = s[k].map(item => project(doc, item))
  if (s.additionalProperties) result.additionalProperties = s.additionalProperties === true
    ? true : project(doc, s.additionalProperties)
  if (s.allOf?.length === 1 && !s.properties) return { ...project(doc, s.allOf[0]), ...result }
  if (s.properties || s.allOf) {
    result.type = 'object'
    result.properties = {}
    const required = new Set()
    for (const part of [...(s.allOf ?? []), s]) {
      const schema = deref(doc, part)
      assert.ok(!schema.type || schema.type === 'object', 'Unsupported scalar allOf')
      for (const [key, property] of Object.entries(schema.properties ?? {})) {
        if (deref(doc, property).readOnly) continue
        result.properties[key] = project(doc, property)
        if (schema.required?.includes(key)) required.add(key)
      }
    }
    if (required.size) result.required = [...required]
    result.additionalProperties ??= false
  }
  return result
}

function openapi(doc, selection) {
  const result = {}
  for (const [path, methods] of Object.entries(selection)) {
    const route = doc.paths[path]
    for (const method of methods.split(' ')) {
      const op = route[method]
      const key = method.toUpperCase() + ' ' + path
      const rule = result[key] = {}
      for (const item of [...(route.parameters ?? []), ...(op.parameters ?? [])]) {
        const p = deref(doc, item)
        if (p.in !== 'query' && p.in !== 'path') continue
        const schema = project(doc, p.schema)
        // A path capture already requires a nonempty string.
        if (p.in === 'path' && schema.type === 'string' && Object.keys(schema).length === 1) continue
        rule[p.in] ??= {}
        rule[p.in][p.name] = schema
        if (p.in === 'query' && p.required) (rule.required ??= []).push(p.name)
      }
      if (method === 'get' || !op.requestBody) continue
      const format = path.startsWith(net + '/acl') ? 'application/hujson' : 'application/json'
      let body = deref(doc, op.requestBody).content[format].schema
      if (path === net + '/settings') {
        const { httpsEnabled } = deref(doc, body).properties
        body = { type: 'object', properties: { httpsEnabled }, required: ['httpsEnabled'] }
      }
      if (key === 'POST /zones/{zone_id}/dns_records') {
        // Staging creates only A records. Select that variant from the union.
        const variants = deref(doc, body).anyOf.flatMap(x => deref(doc, x).oneOf)
        body = variants.find(x => x?.$ref?.endsWith('/dns-records_ARecord'))
      }
      assert.ok(body, 'Missing request body schema for ' + key)
      rule.body = project(doc, body)
    }
  }
  return result
}

function drive(doc) {
  const result = {}
  for (const method of [doc.resources.about.methods.get, ...['list', 'get', 'create'].map(k => doc.resources.files.methods[k])]) {
    const query = { fields: project(doc, doc.parameters.fields) }
    for (const [name, param] of Object.entries(method.parameters)) {
      if (param.location === 'query' && ['q', 'pageToken'].includes(name)) query[name] = project(doc, param)
    }
    const rule = result[method.httpMethod + ' ' + doc.basePath + method.path] = { query }
    if (method.request) {
      const fields = doc.schemas[method.request.$ref].properties
      rule.body = project(doc, { type: 'object', properties: { name: fields.name, appProperties: fields.appProperties } })
    }
  }
  return result
}

const only = process.argv[3]
if (only) assert.ok(Object.hasOwn(sources, only), 'Unknown provider')
const snapshot = only ? JSON.parse(readFileSync(new URL('requests.json', import.meta.url), 'utf8')) : {}
for (const [name, source] of Object.entries(sources)) {
  if (only && only !== name) continue
  let bytes
  if (process.argv[2]) bytes = readFileSync(join(process.argv[2], name))
  else {
    const response = await fetch(source, { redirect: 'error', signal: AbortSignal.timeout(60_000) })
    assert.ok(response.ok, name + ' ' + response.status)
    bytes = Buffer.from(await response.arrayBuffer())
  }
  const doc = name === 'tailscale' ? parse(bytes.toString()) : JSON.parse(bytes)
  snapshot[name] = { source, sha256: createHash('sha256').update(bytes).digest('hex'),
    routes: name === 'drive' ? drive(doc) : openapi(doc, routes[name]) }
}
writeFileSync(new URL('requests.json', import.meta.url), JSON.stringify(snapshot, null, 2) + '\n')
