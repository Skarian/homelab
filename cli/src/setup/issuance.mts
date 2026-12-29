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
    if (existing.every(Boolean) && (!rotate || prior?.operation === operation)) {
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
      issueOne(vault, provider, slot, title, keys, reserved[slot], operation))
    delete reserved[slot]
  }
  await journal.save()
}

async function issueOne(vault: Vault, provider: Issuer, slot: string, title: string, keys: string[], name: string, operation: string | null) {
  const { receipt, raw, prior, existing } = savedCredential(vault, slot, title, keys)
  check(!existing.every(Boolean) || (operation && prior?.operation !== operation), 'Credential changed outside setup. Rerun to reload the vault.')
  const orphan = await provider.lookup(name)
  if (orphan) {
    check(orphan !== prior?.id && name !== prior?.name, 'An existing credential already uses the reserved name.')
    await vault.io.confirm(`Unused ${slot} token ${name} was created earlier without saving its value. Revoke that unused token and try again?`, {
      active: 'Yes, revoke and retry', inactive: 'No, cancel',
    })
    await vault.load()
    check(vault.get(title, receipt) === raw && stable(keys.map(key => vault.get(title, key))) === stable(existing) &&
      await provider.lookup(name) === orphan, 'Reservation changed. Rerun setup to reload the vault.')
    await provider.retire(orphan)
    check(!await provider.lookup(name), 'Provider did not confirm removing the unused token.')
  }
  const issued = await provider.issue(slot, name)
  const absent = keys.filter(key => !issued.values[key])
  check(stable(Object.keys(issued.values).sort()) === stable([...keys].sort()) && !absent.length,
    'Provider returned an incomplete credential for ' + slot + '. ' +
      (absent.length ? 'Missing ' + absent.join(', ') : 'Unexpected credential fields.'))
  const record: Data = { name, id: issued.id, operation }
  if (operation && existing.every(Boolean)) record.prior = prior ? { id: prior.id, name: prior.name } : { legacy: true }
  await vault.put(title, { ...issued.values, [receipt]: stable(record, true) })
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
