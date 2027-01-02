import { applyEdits, type JSONPath, modify, type ParseError, parse } from 'jsonc-parser'

interface Rule {
  src?: string[]
  dst?: string[]
  users?: string[]
  acceptEnv?: string[]
}

interface Rules {
  tagOwners?: Record<string, string[]>
  ssh?: Rule[]
  grants?: Rule[]
  acls?: Rule[]
}

const serverTag = 'tag:server'
const backupTag = 'tag:backup'
const keysForAnsible = ['PROXMOX_PASSWORD', 'REPORT_KEY', 'BACKUP_*']

const signInAsRoot = {
  action: 'accept',
  src: ['autogroup:owner', 'autogroup:admin'],
  dst: [serverTag],
  users: ['root'],
  acceptEnv: keysForAnsible,
}

const reachEverything = { src: ['autogroup:member'], dst: ['*'], ip: ['*'] }

const reachBackupVm = {
  src: [serverTag, 'autogroup:owner', 'autogroup:admin'],
  dst: [backupTag],
  ip: ['tcp:8007'],
}

export function addServerRules(text: string): string {
  const errors: ParseError[] = []
  const rules: Rules = parse(text, errors, { allowTrailingComma: true })
  if (errors.length > 0) throw new Error("Tailscale's access rules could not be read")

  let result = text
  const change = (path: JSONPath, value: unknown, isArrayInsertion = false) => {
    const formattingOptions = { insertSpaces: !/^\t/m.test(text), tabSize: 2 }
    result = applyEdits(
      result,
      modify(result, path, value, { formattingOptions, isArrayInsertion }),
    )
  }

  for (const tag of [serverTag, backupTag]) {
    if (!rules.tagOwners?.[tag]) change(['tagOwners', tag], ['autogroup:admin'])
  }

  const hasSignIn = rules.ssh?.some(
    (rule) =>
      rule.dst?.includes(serverTag) &&
      rule.users?.includes('root') &&
      keysForAnsible.every((key) => rule.acceptEnv?.includes(key)),
  )
  if (!rules.ssh) change(['ssh'], [signInAsRoot])
  else if (!hasSignIn) change(['ssh', rules.ssh.length], signInAsRoot, true)

  for (const kind of ['grants', 'acls'] as const) {
    rules[kind]?.forEach((rule, index) => {
      if (!rule.src?.includes('*')) return
      const others = rule.src.filter((source) => source !== '*' && source !== 'autogroup:member')
      change([kind, index, 'src'], ['autogroup:member', ...others])
    })
  }

  const canReachBackupVm = rules.grants?.some(
    (rule) => rule.src?.includes(serverTag) && rule.dst?.includes(backupTag),
  )
  if (!rules.grants) {
    change(['grants'], rules.acls ? [reachBackupVm] : [reachEverything, reachBackupVm])
  } else if (!canReachBackupVm) {
    change(['grants', rules.grants.length], reachBackupVm, true)
  }
  return result
}
