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
  const prior = raw ? decode(raw, 'Check the ' + slot + ' token receipt in the lab vault.') : null
  const existing = keys.map(key => vault.get(title, key))
  check(!existing.some(Boolean) || existing.every(Boolean), 'Restore the incomplete credential in ' + title + ' from vault history.')
  check(!prior || existing.every(Boolean), 'Restore ' + slot + ' from vault history before changing it.')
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
  journal.save()
  for (const [slot, title, keys] of pending) {
    await issueOne(vault, provider, slot, title, keys, reserved[slot], operation)
    delete reserved[slot]
  }
  journal.save()
}

async function issueOne(vault: Vault, provider: Issuer, slot: string, title: string, keys: string[], name: string, operation: string | null) {
  const { receipt, raw, prior, existing } = savedCredential(vault, slot, title, keys)
  check(!existing.every(Boolean) || (operation && prior?.operation !== operation), 'Credential changed. Reload the vault.')
  const orphan = await provider.lookup(name)
  if (orphan) {
    check(orphan !== prior?.id && name !== prior?.name, 'Existing credential uses the reserved name.')
    await vault.io.confirm(`The unused ${slot} credential ${name} has no saved value. Revoke just that reservation and retry?`)
    vault.load()
    check(vault.get(title, receipt) === raw && stable(keys.map(key => vault.get(title, key))) === stable(existing) &&
      await provider.lookup(name) === orphan, 'Reservation changed. Rerun setup to reload the vault.')
    await provider.retire(orphan)
    check(!await provider.lookup(name), 'Provider has not confirmed removal of the unused token.')
  }
  const issued = await provider.issue(slot, name)
  check(stable(Object.keys(issued.values).sort()) === stable([...keys].sort()) &&
    Object.values(issued.values).every(Boolean), 'Missing provider credential.')
  const record: Data = { name, id: issued.id, operation }
  if (operation && existing.every(Boolean)) record.prior = prior ? { id: prior.id, name: prior.name } : { legacy: true }
  vault.put(title, { ...issued.values, [receipt]: stable(record, true) })
}

export async function retire(journal: Journal, provider: Issuer, slot: string, title: string) {
  const { vault, state } = journal
  const retired = state.rotation.retired ??= []
  if (retired.includes(slot)) return
  const raw = vault.get(title, 'homelab-' + slot)
  if (!raw) return
  const record = decode(raw, 'Invalid credential receipt.')
  const old = record.prior
  if (!old) return
  check(record.operation === state.rotation.id && owned(slot, record.name), 'Unfinished token replacement.')
  check(await provider.lookup(record.name) === record.id, 'Missing replacement credential.')
  if (old.legacy) {
    vault.io.guide(provider.console, `Check consumers and manually retire the old ${slot} grant. Keep the NEW credential named ${record.name}.`)
    check(await vault.io.ask('Type retired after checking the old credential.') === 'retired',
      'Retirement pending. Run homelab credentials rotate again to resume.')
  } else {
    check(old.id !== record.id && owned(slot, old.name), 'Unconfirmed token ownership.')
    const id = await provider.lookup(old.name)
    if (id) {
      check(id === old.id, 'Unexpected credential with the old name.')
      await provider.retire(id)
      check(!await provider.lookup(old.name), 'Provider did not confirm retirement.')
    }
  }
  retired.push(slot)
  journal.save()
}
