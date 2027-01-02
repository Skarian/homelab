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
const keysForVms = ['PROXMOX_PASSWORD', 'GOOGLE_DRIVE']

const signInAsRoot = {
  action: 'accept',
  src: ['autogroup:owner', 'autogroup:admin'],
  dst: [serverTag],
  users: ['root'],
  acceptEnv: keysForVms,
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

  if (!rules.tagOwners?.[serverTag]) change(['tagOwners', serverTag], ['autogroup:admin'])

  const hasSignIn = rules.ssh?.some(
    (rule) =>
      rule.dst?.includes(serverTag) &&
      rule.users?.includes('root') &&
      keysForVms.every((key) => rule.acceptEnv?.includes(key)),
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
  return result
}
