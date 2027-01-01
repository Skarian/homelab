import { check, decode, hex, type Data, type Strings } from '../io.mts'
import { Journal, stable, Vault } from '../vault.mts'

export interface Issuer {
  console: string
  lookup(name: string): Promise<string | undefined>
  issue(slot: string, name: string): Promise<{ id: string, values: Strings }>
  retire(id: string): Promise<void>
}

const owned = (slot: string, name: string) => new RegExp('^homelab-' + slot + '-[0-9a-f]{16}$').test(name)

// Check the same invariant in preview and immediately before issuance.
export function savedCredential(vault: Vault, slot: string, title: string, keys: readonly string[]) {
  const receipt = 'homelab-' + slot
  const raw = vault.get(title, receipt)
  const prior = raw ? decode(raw, 'Check the ' + slot + ' setup record in 1Password.') : null
  const existing = keys.map(key => vault.get(title, key))
  check(!existing.some(Boolean) || existing.every(Boolean), 'Restore the incomplete credential in ' + title + ' from 1Password history.')
  check(!prior || existing.every(Boolean), 'Restore ' + slot + ' from 1Password history before changing it.')
  return { receipt, raw, prior, existing }
}

type Slot = [slot: string, title: string, keys: string[]]

// Reserve a provider's names in one durable write before requesting any
// one-time secret. Each grant is still saved immediately with its own receipt.
export async function issue(journal: Journal, provider: Issuer, slots: Slot[], rotate: boolean) {
  const { state, vault } = journal
  const operation = rotate ? state.rotation.id : null
  const reserved = state.issuing ?? {}
  const pending: Slot[] = []
  for (const [slot, title, keys] of slots) {
    const { prior, existing } = savedCredential(vault, slot, title, keys)
    // A takeover can stop after removing a token that the other computer then
    // saved. Only the provider knows whether that saved value still works.
    const contested = prior && state.replacing?.[slot]?.some((old: Data) => old.id === prior.id)
    const dead = contested && await provider.lookup(prior.name) !== prior.id
    if (existing.every(Boolean) && !dead && (!rotate || prior?.operation === operation)) {
      if (contested) {
        delete reserved[slot]
        settle(state, slot)
      }
      // A previous attempt may have saved the grant but lost its reply.
      if (reserved[slot] && reserved[slot] === prior?.name) delete reserved[slot]
      continue
    }
    reserved[slot] ??= `homelab-${slot}-${hex(8)}`
    check(owned(slot, reserved[slot]), 'Invalid token reservation.')
    state.issuing = reserved
    pending.push([slot, title, keys])
  }
  await journal.save()
  for (const [slot, title, keys] of pending) {
    await vault.io.working('Setting up the ' + slot + ' credential...', () =>
      issueOne(journal, provider, slot, title, keys, operation))
    delete reserved[slot]
  }
  await journal.save()
}

function settle(state: Data, slot: string) {
  delete state.replacing?.[slot]
  if (state.replacing && !Object.keys(state.replacing).length) delete state.replacing
}

async function issueOne(journal: Journal, provider: Issuer, slot: string, title: string, keys: string[], operation: string | null) {
  const { vault, state } = journal
  const { receipt, raw, prior, existing } = savedCredential(vault, slot, title, keys)
  const dead = prior && state.replacing?.[slot]?.some((old: Data) => old.id === prior.id)
  check(!existing.every(Boolean) || dead || (operation && prior?.operation !== operation), 'Credential changed outside setup. Rerun to reload the vault.')
  const unchanged = () => vault.get(title, receipt) === raw &&
    stable(keys.map(key => vault.get(title, key))) === stable(existing)
  let name: string = state.issuing[slot]
  const orphan = await provider.lookup(name)
  if (orphan) {
    check(orphan !== prior?.id && name !== prior?.name, 'An existing credential already uses the reserved name.')
    await vault.io.confirm(`Unused ${slot} token ${name} was created earlier without saving its value. Revoke that unused token and try again?`, {
      active: 'Yes, revoke and retry', inactive: 'No, cancel',
    })
    // Another computer may still be about to save this token. Take over the
    // reservation first: only one of two writers can replace the setup record.
    ;((state.replacing ??= {})[slot] ??= []).push({ name, id: orphan })
    name = state.issuing[slot] = `homelab-${slot}-${hex(8)}`
    await journal.save()
  }
  const abandoned: Data[] | undefined = state.replacing?.[slot]
  if (abandoned) {
    await vault.load()
    check(unchanged(), 'Another computer finished this credential. Rerun setup to use it.')
    for (const old of abandoned) {
      check(owned(slot, old.name) && old.name !== name, 'Invalid token reservation.')
      const id = await provider.lookup(old.name)
      if (!id) continue
      check(id === old.id, 'Reservation changed. Rerun setup to reload the vault.')
      await provider.retire(id)
      check(!await provider.lookup(old.name), 'Provider did not confirm removing the unused token.')
    }
  }
  const issued = await provider.issue(slot, name)
  const absent = keys.filter(key => !issued.values[key])
  check(stable(Object.keys(issued.values).sort()) === stable([...keys].sort()) && !absent.length,
    'Provider returned an incomplete credential for ' + slot + '. ' +
      (absent.length ? 'Missing ' + absent.join(', ') : 'Unexpected credential fields.'))
  if (abandoned) {
    // The previous computer can save its token just after we removed it. That
    // value no longer works, so replace it. Never replace any other change.
    // Without a takeover, the version check in put() refuses other writers.
    await vault.load()
    const saved = decode(vault.get(title, receipt) || '{}', 'Invalid credential record.')
    const late = !unchanged() && abandoned.some(old => old.id === saved.id)
    check(late || unchanged(), 'Another computer changed this credential. Rerun setup to reload the vault.')
  }
  const record: Data = { name, id: issued.id, operation }
  if (dead) { if (prior.prior) record.prior = prior.prior }
  else if (operation && existing.every(Boolean)) record.prior = prior ? { id: prior.id, name: prior.name } : { legacy: true }
  await vault.put(title, { ...issued.values, [receipt]: stable(record, true) })
  if (abandoned) settle(state, slot)
  check(await provider.lookup(name) === issued.id,
    'The new ' + slot + ' token was removed while it was being saved. Finish setup on the other computer, or rerun it here once that one has stopped.')
}

export async function retire(journal: Journal, provider: Issuer, slot: string, title: string) {
  const { vault, state } = journal
  const retired = state.rotation.retired ??= []
  if (retired.includes(slot)) return
  const raw = vault.get(title, 'homelab-' + slot)
  if (!raw) return
  const record = decode(raw, 'Invalid credential record.')
  const old = record.prior
  if (!old) return
  check(record.operation === state.rotation.id && owned(slot, record.name), 'Unfinished token replacement.')
  check(await provider.lookup(record.name) === record.id, 'Missing replacement credential.')
  if (old.legacy) {
    vault.io.guide(provider.console,
      `The new ${slot} credential (${record.name}) is verified. Check if anything else uses the old credential, then revoke the old one. Keep ${record.name}.`,
      `Retire old ${slot} credential`)
    check(await vault.io.ask('Type retired once you have handled the old credential', { placeholder: 'retired' }) === 'retired',
      'Retirement still pending. Run homelab credentials rotate again to resume.')
  } else {
    check(old.id !== record.id && owned(slot, old.name), 'Could not verify ownership of the old token.')
    const id = await provider.lookup(old.name)
    if (id) {
      check(id === old.id, 'Unexpected credential found with the old name.')
      await provider.retire(id)
      check(!await provider.lookup(old.name), 'Provider did not confirm retiring the old token.')
    }
  }
  retired.push(slot)
  await journal.save()
}
