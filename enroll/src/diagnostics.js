// Private error history is deliberately separate from enrollment snapshots,
// the operations dashboard and alert mail. Only the deploy credential reads it.
const prefix = 'diag:'
const rows = store => Array.from(store.kv.list({ prefix }))
const encode = new TextEncoder()
const marker = '[redacted]'
const secretName = /TOKEN|SECRET|PASSWORD|TOTP|ROOT_HASHES|AUTHKEY|PRIVATE_KEY|CREDENTIAL/i

export function clean(store, value, secrets = []) {
  let text = String(value)
  const hidden = new Set(secrets)
  for (const [name, secret] of Object.entries(store.env))
    if (secretName.test(name)) hidden.add(secret)
  const values = [...hidden].filter(x => typeof x === 'string' && x.length > 3).sort((a, b) => b.length - a.length)
  for (const secret of values) text = text.replaceAll(secret, marker)
  text = text.replace(/\r\n/g, '\n').replace(/\x1b\[[0-?]*[ -/]*[@-~]|[\x00-\x09\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '')
  for (const secret of values) text = text.replaceAll(secret, marker)
  return text
    .replace(/-----BEGIN [^\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^\n]*PRIVATE KEY-----|$)/g, marker)
    .replace(/\b(?:tskey-\w+-|github_pat_|gh[pousr]_|ops_|ya29\.|GOCSPX-|eyJ[\w-]*\.)[^\s"',;]+/gi, marker)
    .replace(/\$6\$[\w./]+\$[\w./]+/g, marker)
    .replace(/(?:otpauth|op):\/\/[^\s"'<>]+/gi, marker)
    .replace(/(https?:\/\/)[^/\s"'<>]+:[^/\s"'<>]+@/gi, '$1' + marker + '@')
    .replace(/(https?:\/\/[^\s?"'<>]+)\?[^\s"'<>]+/gi, '$1?' + marker)
    .replace(/(\b(?:bearer|basic|PVEAPIToken|PDMAPIToken)\b[ =]+)[^\s"',;]+/gi, '$1' + marker)
    .replace(/(["']?\b(?:[\w-]*[_-])?(?:token|secret|password|passwd|otp|key|cookie|authorization|authkey|credential|refresh|apiKey|clientSecret|value)["']?\s*[:=]\s*)(?:"(?:[^"\\]|\\.)*"|'[^']*'|[^\n,}]+)/gi, '$1' + marker)
}

// Extract error text, never an arbitrary JSON response, headers or request.
function providerMessage(body) {
  let data
  try { data = JSON.parse(body) } catch { return body }
  const parts = []
  function visit(value, label = '', depth = 0) {
    if (depth > 20) return
    if (typeof value === 'string' || typeof value === 'number') parts.push((label ? label + '  ' : '') + value)
    else if (Array.isArray(value)) for (const item of value) visit(item, label, depth + 1)
    else if (value && typeof value === 'object') {
      for (const [key, item] of Object.entries(value))
        if (/^(errors?|error_description|msg|message|description|reason|code|cause|field|details?|status|hint|location|violations|resource|type|title|help|summary|error_chain)$/i.test(key))
          visit(item, key === 'message' ? '' : key, depth + 1)
    }
  }
  visit(data)
  return parts.join('\n') || 'No error message in the API response'
}

function describe(error) {
  const parts = [], seen = new Set()
  while (error && !seen.has(error)) {
    seen.add(error)
    // JSON.parse errors can include arbitrary snippets of a successful secret response.
    parts.push(error instanceof SyntaxError ? 'Invalid JSON ' + (error.message.match(/at position \d+.*$/)?.[0] ?? '')
      : error.stack || String(error))
    error = error.cause
  }
  return parts.join('\nCaused by  ')
}

// References and timings change on every retry of the same failure.
const identity = row => JSON.stringify(['action', 'host', 'generation', 'run', 'attempt', 'job', 'commit', 'status', 'code', 'command']
  .map(field => row[field] ?? null).concat(row.message.replace(/\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b|\b\d+ (?=ms\b|milliseconds\b)/g, '#')))

// Optional, for callers that predate it.
export const validAttempt = value => value == null || /^[1-9]\d{0,7}$/.test(String(value))

// Avoid a broken diagnostics store hiding the original failure or changing a
// successful write into a retry. The caller can offer a local journal fallback.
export function record(store, action, error, metadata = {}, secrets = [], result = {}) {
  try {
    const at = new Date().toISOString(), id = crypto.randomUUID()
    const entry = { at, id, event: 'failure', worker: store.env.WORKER_COMMIT, action,
      ...(store.command && { command: store.command }), ...metadata, message: clean(store, typeof error === 'string' ? error : describe(error), secrets) }
    const bytes = encode.encode(JSON.stringify(entry)).byteLength
    // This Durable Object uses SQLite. Keep a full multi-line stack or job
    // transcript together and reserve headroom for the other recent events.
    if (bytes > 2 * 1024 * 1024) {
      entry.originalBytes = bytes
      entry.truncated = true
      result.truncated = true
      entry.message = entry.message.slice(0, 120000) + '\n[private history limit]\n' + entry.message.slice(-120000)
    }
    // Keep the first occurrence and count its repeats. A retry loop must not
    // push the original error out of the history.
    const recent = rows(store).filter(([, row]) => Date.now() - Date.parse(row.last ?? row.at) < 86_400_000)
    const repeat = recent.find(([, row]) => identity(row) === identity(entry))
    if (repeat) {
      store.kv.put(repeat[0], { ...repeat[1], count: (repeat[1].count ?? 1) + 1, last: at })
      return repeat[1].id
    }
    // Variable output can defeat that comparison. Keep nine causes and the latest.
    const related = entry.host && !entry.run ? recent.filter(([, row]) => !row.run &&
      ['action', 'host', 'generation'].every(field => row[field] === entry[field])) : []
    if (related.length >= 10) store.kv.delete(related.at(-1)[0])
    const key = prefix + at + ':' + String(++store.memory.sequence).padStart(10, '0') + ':' + id
    store.kv.put(key, entry)
    const history = rows(store).sort(([, a], [, b]) => Date.parse(a.last ?? a.at) - Date.parse(b.last ?? b.at))
    let total = 0
    for (const [index, [name, value]] of history.reverse().entries()) {
      total += encode.encode(JSON.stringify(value)).byteLength
      if (index >= 100 || total > 4 * 1024 * 1024) store.kv.delete(name)
    }
    return id
  } catch (error) {
    storageFailure('Could not save a private diagnostic', error)
  }
}

// Use after authentication. A parser's error can contain the submitted
// data. Keep the location, without blaming the first field we check.
export class InvalidBody extends Error {}
export async function requestObject(request) {
  let body
  try { body = await request.json() }
  catch (error) {
    if (!(error instanceof SyntaxError)) throw error
    const location = error.message.match(/at position \d+(?: \(line \d+ column \d+\))?/)?.[0]
    throw new InvalidBody('Invalid JSON in the request body' + (location ? ' ' + location : ''))
  }
  if (!body || typeof body !== 'object' || Array.isArray(body))
    throw new InvalidBody('Expected a JSON object in the request body')
  return body
}

export async function diagnostics(request) {
  const headers = { 'Cache-Control': 'no-store' }
  if (request.method === 'GET') return Response.json({ events: rows(this).map(([, row]) => row) }, { headers })
  const body = await requestObject(request)
  const fields = { run: /^[1-9]\d{0,19}$/, attempt: /^[1-9]\d{0,7}$/, job: /^[\w-]{1,100}$/, commit: /^[a-f0-9]{40}$/ }
  const valid = (value, pattern) => typeof value === 'string' && pattern.test(value)
  if (!valid(body?.action, /^[a-zA-Z][\w .-]{0,99}$/) || typeof body.message !== 'string' || !body.message ||
      !valid(body.run, fields.run) || Object.entries(fields).some(([k, re]) => k in body && !valid(body[k], re)) ||
      Object.keys(body).some(k => !['action', 'message', ...Object.keys(fields)].includes(k)))
    return new Response('invalid diagnostic', { status: 400 })
  const { action, message, ...metadata } = body
  const result = {}
  const id = record(this, action, message, metadata, [], result)
  return Response.json({ id, ...result }, { status: id ? 200 : 503, headers })
}

// Keep the Cloudflare log useful when the diagnostic store itself fails.
// Only emit the category and source location in this less private channel.
function storageFailure(description, error) {
  const where = error?.stack?.match(/\b[\w-]+\.js:\d+:\d+/)?.[0]
  console.error(description, error instanceof Error ? error.name : 'unknown', where)
}

// Called only after matching the existing per-host, per-generation credential.
// Never let a broken diagnostic invalidate a backup or mark a host healthy.
// Returns the reference, or nothing when the error could not be saved.
export function hostFailure(store, action, host, generation, input, token) {
  if (!input || typeof input.message !== 'string' || !input.message.trim()) return
  const message = clean(store, input.message, [token])
  const metadata = { host, generation }
  if (typeof input.invocation === 'string' && /^[a-f0-9]{32}$/.test(input.invocation)) metadata.invocation = input.invocation
  return record(store, action, message, metadata)
}

export async function providerFailure(store, action, response, secrets = [], context = {}) {
  const metadata = { ...context, status: response.status }
  for (const key of ['x-github-request-id', 'x-request-id', 'x-tailscale-request-id', 'cf-ray', 'retry-after']) {
    const value = response.headers?.get(key)
    if (value) metadata[key] = clean(store, value, secrets).slice(0, 200)
  }
  let message
  try { message = providerMessage(await response.text()) || 'Empty error response' }
  catch (error) { message = 'Could not read the error response\n' + describe(error) }
  return record(store, action, message, metadata, secrets)
}

export function failureResponse(id, status = 502, reason = 'Operation failed') {
  return new Response(reason + (id ? ' (reference ' + id + ')' : ''), {
    status, headers: { 'Cache-Control': 'no-store', ...(id && { 'X-Homelab-Error': id }) },
  })
}

// Use only after authentication. Describe the failed check without echoing
// any rejected input, identity, snapshot or credential.
export function rejected(store, action, reason, status = 400, context = {}) {
  const id = record(store, action, reason, { ...context, status })
  return Response.json({ error: reason }, { status, headers: {
    'Cache-Control': 'no-store', ...(id && { 'X-Homelab-Error': id }),
  } })
}
