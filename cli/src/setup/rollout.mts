import { check, hex, sha256, type Data } from '../io.mts'
import { Environment, Failed, GitHub } from '../github.mts'
import { Journal, metadata, stable, Vault } from '../vault.mts'
import type { Schema } from './proof.mts'

// Save the attempt first. A lost dispatch response can be recovered by
// searching for the unique public run title before trying another dispatch.
export async function workflow(journal: Journal, gh: GitHub, entry: Data, name: string, label: string, inputs: Data) {
  if (entry.passed) return
  if (!entry.attempt) {
    entry.attempt = hex(12)
    await journal.save()
  }
  const title = label + ' ' + entry.attempt
  if (!entry.run) {
    const request = { ...inputs, receipt: entry.attempt }
    // Repeating a credential check is harmless. Repeating a deployment is not.
    entry.run = name === 'credentials' ? await gh.findDispatch(name, title) ?? await gh.dispatch(name, request) :
      await gh.dispatchOnce(entry, 'sent', () => journal.save(), name, title, request)
    await journal.save()
  }
  try { await gh.wait(entry.run, name, title) }
  catch (error) {
    if (error instanceof Failed) {
      // Saving the failed attempt can itself fail. Retain both errors.
      gh.io.diagnostics.capture('Verify ' + name + ' workflow', error)
      entry.failed = entry.run
      delete entry.run
      delete entry.attempt
      delete entry.sent
      await journal.save()
    }
    throw error
  }
  entry.passed = true
  await journal.save()
}

export async function verifyBinding(journal: Journal, env: Environment, vault: Vault, schema: Schema, recovery?: Vault) {
  const gh = env.github
  const items = Object.fromEntries(Object.keys(schema).map(name => [name, [vault.items[name].id, vault.items[name].version]]))
  const target = { items, vault: vault.id, environment: env.name, repo: gh.repo, domain: journal.state.target.domain,
    ...(recovery && { recovery: recovery.id }) }
  const fingerprint = sha256(stable([target, vault.name, env.secrets], true))
  const checks = journal.state.checks ??= {}
  const batch = journal.state.rotation?.id ?? null
  const prior = checks[env.name]
  if (prior?.fingerprint !== fingerprint || (batch && batch !== prior.batch)) {
    checks[env.name] = { fingerprint, ticket: hex(16), batch, attempt: hex(12) }
  }
  const entry = checks[env.name]
  const verification = stable({ ...target, ticket: entry.ticket }, true)
  // Save the dispatch attempt and the matching receipt before starting a run.
  // Production keeps both fields on the same Login. Staging is a separate vault.
  if (vault === journal.vault) await journal.save(verification)
  else {
    await journal.save()
    await vault.put(metadata, { 'homelab-check': verification })
  }
  await workflow(journal, gh, entry, 'credentials', 'Credential check', { target: env.name, ticket: entry.ticket })
}

export async function accounts(journal: Journal, environments: Environment[]) {
  const io = journal.vault.io
  for (const env of environments) {
    const record = journal.state['account-' + env.name]
    if (!record?.previous) continue
    const { previous, label } = record
    const pattern = new RegExp('^homelab-' + env.name + '-[a-f0-9]{8}$')
    check((previous === 'legacy' || pattern.test(previous)) && pattern.test(label) && previous !== label,
      'Review the service account names in 1Password.')
    io.guide('https://my.1password.com/developer-tools/infrastructure-secrets',
      `GitHub Actions verified ${label}. Check whether anything else uses the previous ${env.name} account (${previous}) and revoke it if not.`,
      `Retire old ${env.name} service account`)
    await io.confirm('Has the previous service account been revoked or confirmed still needed elsewhere?', {
      active: 'Yes, done', inactive: 'Not yet',
    })
    delete record.previous
    await journal.save()
  }
}
