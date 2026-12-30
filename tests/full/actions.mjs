// Run the real workflow files. Only actions that install a tool or reach an
// outside provider are replaced. Every `run:` step, condition, environment
// value and step output comes from the workflow itself.
import { spawn } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, openSync, closeSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { format as sprintf } from 'node:util'
import { createRequire } from 'node:module'

const { parse } = createRequire(new URL('../../cli/package.json', import.meta.url))('yaml')
const prefix = 'Skarian/homelab/.github/workflows/'

export function evaluate(source, contexts, status) {
  const call = { ...status, fromJSON: JSON.parse, startsWith: (a, b) => String(a).startsWith(b), contains: (a, b) => a.includes(b),
    format: (text, ...args) => text.replace(/\{(\d)\}/g, (_, i) => args[i]) }
  const get = path => path.split('.').reduce((value, key) => value?.[key], contexts) ?? ''
  // GitHub quotes with '' only. Contexts are plain dotted paths in this repository.
  const js = source.replace(/'((?:[^']|'')*)'|\b(github|vars|inputs|secrets|env|steps|needs|matrix|runner|job)((?:\.[\w-]+)+)/g,
    (_, text, root, rest) => root ? 'get(' + JSON.stringify(root + rest) + ')' : JSON.stringify(text.replaceAll("''", "'")))
  return new Function('get', ...Object.keys(call), 'return (' + js + ')')(get, ...Object.values(call))
}

function expand(value, contexts, status) {
  if (typeof value !== 'string') return value
  const whole = /^\$\{\{((?:(?!\}\}).)*)\}\}$/s.exec(value.trim())
  if (whole) return evaluate(whole[1], contexts, status)
  return value.replace(/\$\{\{(.*?)\}\}/gs, (_, code) => String(evaluate(code, contexts, status)))
}
const strings = (map, contexts) => Object.fromEntries(Object.entries(map ?? {}).map(([k, v]) => [k, String(expand(v, contexts))]))

function typed(inputs, schema = {}) {
  return Object.fromEntries(Object.entries(schema).map(([name, field]) => {
    const value = inputs[name] ?? field.default ?? (field.type === 'boolean' ? false : '')
    return [name, field.type === 'boolean' ? String(value) === 'true' : value]
  }))
}

function condition(source, contexts, state) {
  const text = source === undefined ? 'success()' : String(source).replace(/^\$\{\{(.*)\}\}$/s, '$1').trim()
  const status = { always: () => true, success: () => state.ok, failure: () => !state.ok, cancelled: () => false }
  const ready = /\b(always|success|failure|cancelled)\(\)/.test(text) || state.ok
  return ready && !!evaluate(text, contexts, status)
}

export function title(run, lab) {
  const workflow = parse(lab.show(run.head_sha, run.path))
  const inputs = typed(run.inputs, workflow.on.workflow_dispatch?.inputs)
  const name = workflow['run-name'] && String(expand(workflow['run-name'], { inputs, github: { event_name: run.event } })).trim()
  return { name: workflow.name, title: name || (run.event === 'push' ? lab.git('log', '-1', '--format=%s', run.head_sha) : workflow.name) }
}

export async function execute(run, lab) {
  const caller = parse(lab.show(run.head_sha, run.path))
  const { env: settings, engine, work } = lab
  const github = { ref: 'refs/heads/main', actor: run.actor.login, repository_owner: lab.repo.split('/')[0], repository: lab.repo,
    event_name: run.event, run_attempt: '1', run_id: String(run.id), sha: run.head_sha, token: 'fixture-actions', event: { before: run.before } }
  const base = { github, vars: settings.vars(), secrets: settings.secrets(), runner: { temp: join(work, 'runner/temp') } }
  let inputs = typed(run.inputs, caller.on.workflow_dispatch?.inputs)
  let workflow = caller, name = ''
  const outer = Object.values(caller.jobs)[0]
  if (outer.uses) {
    if (!outer.uses.startsWith(prefix)) throw Error('Unexpected reusable workflow ' + outer.uses)
    if (outer.if && !condition(outer.if, { ...base, inputs }, { ok: true })) return finish(run, [])
    const child = outer.uses.slice(prefix.length).split('@')[0]
    workflow = parse(readFileSync(join(engine, '.github/workflows', child), 'utf8'))
    const values = Object.fromEntries(Object.entries(outer.with ?? {}).map(([k, v]) => [k, expand(v, { ...base, inputs })]))
    inputs = typed(values, workflow.on.workflow_call.inputs)
    name = 'homelab / '
  }
  const needs = {}
  for (const [id, job] of Object.entries(workflow.jobs)) {
    const contexts = { ...base, inputs, needs, env: strings(workflow.env, { ...base, inputs }), steps: {}, id,
      job: { workflow_repository: outer.uses ? 'Skarian/homelab' : lab.repo, workflow_sha: lab.revision } }
    const parents = [job.needs ?? []].flat()
    const row = { id: run.jobs.length + 1 + run.id * 100, name: name + (job.name?.startsWith('deploy (') ? 'deploy (deploy)' : job.name ?? id), steps: [], status: 'in_progress', conclusion: null }
    run.jobs.push(row)
    if (condition(job.if, contexts, { ok: parents.every(p => needs[p].result === 'success') })) {
      contexts.matrix = { pass: 'deploy' }
      row.conclusion = await steps(run, row, job, contexts, lab)
    } else row.conclusion = 'skipped'
    row.status = 'completed'
    needs[id] = { result: row.conclusion }
    lab.save()
  }
  finish(run, run.jobs)
}

function finish(run, jobs) {
  const results = jobs.map(j => j.conclusion)
  run.conclusion = results.includes('failure') ? 'failure' : results.includes('success') ? 'success' : 'skipped'
}

async function steps(run, row, job, contexts, lab) {
  const root = join(lab.work, 'runner'), temp = join(root, 'temp'), workspace = join(root, 'homelab')
  // Every GitHub job starts on a new machine.
  rmSync(root, { recursive: true, force: true })
  for (const dir of [temp, join(root, 'home'), join(root, 'bin')]) mkdirSync(dir, { recursive: true })
  lab.resetHosts()
  const { github } = contexts
  const files = Object.fromEntries(['ENV', 'OUTPUT', 'PATH', 'STEP_SUMMARY'].map(k => ['GITHUB_' + k, join(temp, k)]))
  for (const file of Object.values(files)) writeFileSync(file, '')
  const process_ = { PATH: '/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin', HOME: join(root, 'home'), LANG: 'C.UTF-8', CI: 'true', GITHUB_ACTIONS: 'true',
    PIP_CACHE_DIR: join(lab.work, 'cache/pip'), npm_config_cache: join(lab.work, 'cache/npm'), TF_PLUGIN_CACHE_DIR: join(lab.work, 'cache/terraform'),
    RUNNER_TEMP: temp, RUNNER_ENVIRONMENT: 'github-hosted', RUNNER_OS: 'Linux', GITHUB_JOB: contexts.id, GITHUB_WORKSPACE: workspace, SSH_AUTH_SOCK: lab.agent,
    ...Object.fromEntries(['ref', 'actor', 'repository_owner', 'repository', 'event_name', 'run_attempt', 'run_id', 'sha']
      .map(k => ['GITHUB_' + k.toUpperCase(), github[k]])), ...files }
  contexts.env = { ...contexts.env, ...strings(job.env, contexts) }
  const state = { ok: true }, extra = []
  for (const [i, step] of job.steps.entries()) {
    const label = step.name ?? (step.uses ? 'Run ' + step.uses : 'Run ' + step.run.split('\n')[0])
    const entry = { number: i + 1, name: label, status: 'completed', conclusion: 'skipped' }
    row.steps.push(entry)
    // Step-level env is not visible to its own condition, except through outer scopes.
    if (!condition(step.if, contexts, state)) continue
    const log = join(lab.work, 'runs', String(run.id), row.name.replace(/[/:]/g, ''), `${entry.number}_${label.replace(/[^\w.-]+/g, ' ').slice(0, 80)}.txt`)
    mkdirSync(join(log, '..'), { recursive: true })
    const own = strings(step.env, contexts)
    const env = { ...process_, ...contexts.env, ...own, PATH: [...extra, process_.PATH].join(':') }
    writeFileSync(files.GITHUB_OUTPUT, '')
    const with_ = strings(step.with, contexts)
    let code = 0, outputs = {}
    const exec = (args, more = {}) => spawnLogged(args, { cwd: existsSync(workspace) ? workspace : temp, env: { ...env, ...more } }, log)
    try {
      if (step.run) {
        writeFileSync(join(temp, 'step.sh'), expand(step.run, contexts))
        code = await exec(['bash', ...(step.shell ? ['--noprofile', '--norc', '-eo', 'pipefail'] : ['-e']), join(temp, 'step.sh')])
        // The deployment calls the locked Wrangler by path. Publish to the local Worker instead.
        if (step.run.startsWith('npm ci --prefix enroll') && !code) {
          const target = join(workspace, 'enroll/node_modules/.bin/wrangler')
          rmSync(target, { force: true })
          symlinkSync(lab.tool, target)
        }
      } else ({ code = 0, outputs = {} } = await action(step.uses, with_, own, { exec, workspace, temp, root, extra, contexts, lab, github, log }) ?? {})
    } catch (error) { appendFileSync(log, sprintf(error) + '\n'); code = 1 }
    Object.assign(contexts.env, pairs(files.GITHUB_ENV))
    writeFileSync(files.GITHUB_ENV, '')
    for (const line of readFileSync(files.GITHUB_PATH, 'utf8').split('\n').filter(Boolean)) if (!extra.includes(line)) extra.unshift(line)
    outputs = { ...outputs, ...pairs(files.GITHUB_OUTPUT) }
    entry.conclusion = code ? 'failure' : 'success'
    if (step.id) contexts.steps[step.id] = { outputs, outcome: entry.conclusion, conclusion: entry.conclusion }
    if (code) { appendFileSync(log, `##[error]Process completed with exit code ${code}.\n`); state.ok = false }
    lab.record(`run ${run.id} ${entry.conclusion} ${label}`)
    lab.save()
  }
  return state.ok ? 'success' : 'failure'
}

async function action(uses, with_, env, { exec, workspace, temp, root, extra, contexts, lab, github, log }) {
  const name = uses.split('@')[0]
  if (name === 'actions/checkout') {
    mkdirSync(workspace, { recursive: true })
    const code = await exec(['git', 'clone', '--quiet', lab.origin, workspace])
    return { code: code || await exec(['git', '-C', workspace, 'checkout', '--quiet', github.sha]) }
  }
  if (name === '$/.github/actions/assemble') {
    // GitHub downloads the action's own repository at the pinned revision.
    const archive = join(root, 'actions')
    if (!existsSync(archive)) {
      mkdirSync(archive)
      const code = await exec(['bash', '-c', `git -C '${lab.engine}' archive ${lab.revision} | tar -x -C '${archive}'`])
      if (code) return { code }
    }
    return { code: await exec(['python3', '-I', join(archive, '.github/actions/assemble/assemble.py')],
      { ENGINE_SHA: contexts.job.workflow_sha, INSTALLER_ONLY: with_['installer-only'] ?? 'false', GITHUB_ACTION_PATH: archive + '/.github/actions/assemble' }) }
  }
  if (name === 'hashicorp/setup-terraform') return add('terraform', lab.terraform)
  if (name === '1password/install-cli-action') return add('op', lab.tool)
  if (name === 'tailscale/github-action') {
    if (!with_['oauth-client-id'] || !with_.audience || with_.tags !== 'tag:ci') throw Error('Missing Tailscale federation settings')
    return
  }
  if (name === '1password/load-secrets-action') {
    const outputs = {}
    for (const [key, ref] of Object.entries(env)) {
      if (!ref.startsWith('op://')) continue
      const value = lab.op(['read', ref], undefined, env)
      lab.mask(value)
      if (with_['export-env'] === 'true') contexts.env[key] = value
      else outputs[key] = value
    }
    return { outputs }
  }
  throw Error('No local stand-in for ' + uses)

  function add(tool, target) {
    symlinkSync(target, join(root, 'bin', tool))
    extra.push(join(root, 'bin'))
    appendFileSync(log, 'Added ' + tool + '\n')
  }
}

function pairs(file) {
  return Object.fromEntries(readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => {
    const at = line.indexOf('=')
    if (at < 1) throw Error('Multi-line workflow values are not supported here')
    return [line.slice(0, at), line.slice(at + 1)]
  }))
}

function spawnLogged([command, ...args], options, log) {
  const file = openSync(log, 'a')
  return new Promise(resolve => {
    const child = spawn(command, args, { ...options, stdio: ['ignore', file, file] })
    child.on('error', error => { appendFileSync(log, error.message + '\n'); resolve(127) })
    child.on('close', (code, signal) => { closeSync(file); resolve(signal ? 143 : code) })
  })
}
