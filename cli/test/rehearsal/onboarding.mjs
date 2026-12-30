// Run with run.sh. Test the actual installed command across separate processes,
// preserving only the lab's simulated provider data and local checkout.
import assert from 'node:assert/strict'
import { execFile, execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { networkInterfaces } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { promisify, stripVTControlCharacters } from 'node:util'
import { Providers, withPreflight } from '../providers.mjs'
import { services } from './servers.mjs'

const cli = '/installed/bin/homelab'
const approvals = [['Inspect GitHub, Cloudflare and Tailscale?', 'y'], ['Inspect 1Password for example.test?', 'y'],
  ['Apply these changes and verify access in GitHub?', 'y']]
const key = ['Paste the temporary Tailscale API key', 'tskey-api-' + 'a'.repeat(40) + '\r']
const home = '/tmp/owner'
const dummy = 'disposable-test-passphrase\r'
// OpenSSH may include the key path or just print "Enter passphrase:".
// Answer only at the expected point in the terminal conversation.
const passphrase = ['Enter passphrase', dummy]
const google = id => [['Waiting for the Google download', () => {
  const client_id = id + '-abc.apps.googleusercontent.com'
  writeFileSync(join(home, 'Downloads', 'client_secret_' + client_id + '.json'),
    JSON.stringify({ installed: { client_id, client_secret: 'NEVER_ECHO' } }))
}]]

async function interactive(lab, env, prompts, expected, command = 'init') {
  // Real terminal modes, prompt rendering, keyboard input, signal and exit status.
  const child = spawn('script', ['-qefc', 'stty cols 180 rows 50; exec ' + cli + ' ' + command, '/dev/null'],
    { cwd: lab.cwd, env, timeout: 90000 })
  let screen = '', pending = '', sent = 0
  child.stdout.setEncoding('utf8')
  child.stderr.pipe(process.stderr, { end: false })
  child.stdout.on('data', chunk => {
    screen += chunk
    pending += chunk
    if (sent === prompts.length || !stripVTControlCharacters(pending).includes(prompts[sent][0])) return
    const answer = prompts[sent++][1]
    pending = ''
    // Let the prompt enter raw mode before answering. The next prompt must
    // be visible before another answer is sent.
    setTimeout(() => {
      if (typeof answer === 'function') return answer()
      if (!answer.endsWith('\r') || answer.length === 1) return child.stdin.write(answer)
      child.stdin.write(answer.slice(0, -1))
      setTimeout(() => child.stdin.write('\r'), 20)
    }, 40)
  })
  const [code] = await once(child, 'close')
  const output = stripVTControlCharacters(screen)
  assert.doesNotMatch(output, /disposable-test-passphrase|NEVER_ECHO|otpauth:|ops_|tskey-api-|github_pat_/)
  assert.equal(code, expected, 'Waiting for ' + (prompts[sent]?.[0] ?? 'exit') + '\n' + output.slice(-1600))
  assert.equal(sent, prompts.length)
  lab.output.push(output)
  return output
}

test('installed CLI recovers from a 400 in a fresh process, verifies and reruns without writes', async t => {
  assert.ok(Object.values(networkInterfaces()).flat().every(i => i.internal), 'run in the network-disabled container')
  const lab = new Providers(t)
  const hosts = process.argv.slice(2)
  const { chain, connect, seen } = await services(t, lab, hosts)
  const bin = join(lab.cwd, 'bin')
  mkdirSync(bin)
  const shim = (name, body) => writeFileSync(join(bin, name), '#!/bin/sh\nset -eu\n' + body + '\n', { mode: 0o700 })
  shim('xdg-open', 'exit 0')
  shim('gh', 'export GH_TOKEN=fixture-gh\nexec /tools/gh "$@"')
  shim('tailscale', 'exec /tools/tailscale --socket=/tmp/tailscaled.sock "$@"')
  shim('rclone', 'if [ "$1" = --version ]; then exec /tools/rclone "$@"; fi\n' +
    'exec node /src/cli/test/drive-consent.mjs /tools/rclone "$@"')
  shim('cf', 'exec node /src/cli/test/rehearsal/provider.mjs cf "$@"')
  shim('op', [
    'case "$*" in',
    '  *--help|--version) exec /tools/op "$@" ;;',
    '  "item get "*) export OP_CONNECT_TOKEN=fixture OP_CONNECT_HOST=http://127.0.0.1:' + connect,
    '    exec /tools/op "$@" ;;',
    '  *) exec node /src/cli/test/rehearsal/provider.mjs op "$@" ;;',
    'esac',
  ].join('\n'))
  mkdirSync(home)
  mkdirSync(join(home, 'Downloads'))
  const env = { PATH: bin + ':' + process.env.PATH, HOME: home, OP_CONFIG_DIR: join(lab.cwd, '.op'),
    OP_BIOMETRIC_UNLOCK_ENABLED: 'false', OP_CACHE: 'false', TERM: 'xterm', LANG: 'C.UTF-8',
    NODE_EXTRA_CA_CERTS: chain, SSL_CERT_FILE: chain, NO_COLOR: '1' }
  const options = { cwd: lab.cwd, env, encoding: 'utf8' }
  execFileSync('git', ['init', '-q', '-b', 'main'], options)
  execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/owner/homelab.git'], options)

  const empty = lab.snapshot()
  async function command(...args) {
    const { stdout, stderr } = await promisify(execFile)(cli, [...args, '--json'], { ...options, timeout: 30000 })
    assert.equal(stderr, '')
    lab.output.push(stdout)
    const result = JSON.parse(stdout)
    assert.ok(result.ok)
    return result.data
  }
  assert.equal((await command('doctor')).repo, lab.repo)
  await interactive(lab, env, [[approvals[0][0], '\x03']], 130)
  assert.equal(seen.size, 0)
  const check = await command('doctor', '--providers', '--allow-providers')
  assert.equal(check.providers.filter(p => p.ok).length, 4)
  const plan = () => command('init', '--dry-run', '--allow-providers', '--allow-vaults')
  await assert.rejects(plan, error => {
    assert.equal(error.code, 1)
    assert.match(JSON.parse(error.stdout).error.message, /Fixture lacks repository secrets access/)
    return true
  })
  assert.deepEqual(lab.snapshot(), empty)
  const preview = await plan()
  assert.ok(preview.gaps.length)
  assert.deepEqual(lab.snapshot(), empty)
  const failure = await interactive(lab, env, [...approvals, ['Use owner@lab.test for the lab owner', '\r'],
    ['Choose a public SSH key', '\r'],
    passphrase, ['Enter same passphrase again', dummy], passphrase,
    ['Encrypt agreement for your lab dashboards?', 'y'],
    ['Paste the new fine-grained GitHub token', 'github_pat_' + 'b'.repeat(40) + '\r'], key,
    ['Apply these Tailscale changes?', 'y']], 1)
  const logs = join(home, '.local/state/homelab/logs')
  const history = () => readdirSync(logs).map(f => readFileSync(join(logs, f), 'utf8')).join('\n')
  for (const where of [failure, history()]) {
    assert.match(where, /Invalid issuer tag in fixture policy/)
    assert.match(where, /synthetic-approval-400/)
  }
  assert.equal(lab.jobs.length, 1)
  const issued = Object.keys(lab.tokens)
  assert.equal(issued.length, 4)
  const resumed = await interactive(lab, env, [...approvals, key, ...google(111),
    ['Use this Google account for VM backups?', '\x1b[A\r'], ...google(222)], 0)
  assert.match(resumed, /Setup complete for example\.test/)
  assert.equal(lab.writes.filter(w => w === 'policy').length, 1)
  assert.match(lab.policy, /Keep this private note/)
  assert.doesNotMatch(failure + resumed, /Keep this private note/)
  assert.deepEqual(Object.keys(lab.tokens), issued)
  assert.equal(Object.keys(lab.keys).length, 3)
  assert.deepEqual(lab.jobs.map(j => j.conclusion), ['skipped', 'success'])
  assert.deepEqual(seen, new Set([...hosts.filter(h => h !== 'enroll.example.test'), 'gh api', 'gh secret set', 'op item get', 'tailscale status']))
  await lab.proof()
  const before = lab.snapshot()
  await interactive(lab, env, approvals, 0)
  const status = await command('credentials', 'status', '--allow-providers', '--allow-vaults')
  assert.deepEqual(status.gaps, [])
  assert.deepEqual(lab.snapshot(), before)
  withPreflight(lab)
  const confirmed = await interactive(lab, env, [...approvals.slice(0, 2),
    ['Do you have access on both devices', 'y'], ['Recovery key', '\r'], passphrase], 0, 'preflight')
  assert.match(confirmed, /All preflight checks passed/)
  assert.equal(lab.jobs.filter(j => j.head_sha).length, 5)
  assert.equal(lab.repoVars.LAB_ENABLED, undefined)
  const activated = await interactive(lab, env, [...approvals.slice(0, 2),
    ['Publish the service and enable deployments once verified?', 'y']], 0, 'activate')
  assert.match(activated, /first pending and the gate closed/)
  assert.equal(lab.repoVars.LAB_ENABLED, 'true')
  assert.equal(lab.jobs.filter(j => j.inputs.activate_revision).length, 1)
  assert.ok(seen.has('enroll.example.test'))
  const ready = lab.snapshot()
  await interactive(lab, env, approvals.slice(0, 2), 0, 'activate')
  assert.deepEqual(lab.snapshot(), ready)
  assert.doesNotMatch(history(), /disposable-test-passphrase|BEGIN OPENSSH PRIVATE KEY/)
  lab.output.push(history())
})
