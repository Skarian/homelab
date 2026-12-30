import type { Node, ParseError } from 'jsonc-parser'
import { getNodeValue, parseTree, printParseErrorCode, stripComments } from '../vendor/ui.mts'
import { check, type Data } from '../io.mts'
import { stable } from '../vault.mts'

// Only insert text. Reformatting or serializing the full tailnet policy loses
// comments, commented-out rules, and potentially precision in unrelated values.
export function policyDocument(text: string) {
  const errors: ParseError[] = []
  const root = parseTree(text, errors, { allowTrailingComma: true })
  const first = errors[0]
  check(root?.type === 'object' && !first, first
    ? 'Cannot edit Tailscale policy. ' + printParseErrorCode(first.error) + ' at offset ' + first.offset + '.'
    : 'Tailscale returned no policy object.')
  function unique(node: Node) {
    if (node.type === 'object') {
      const names = node.children?.map(child => child.children![0].value as string) ?? []
      check(new Set(names).size === names.length, 'Duplicate Tailscale policy field at offset ' + node.offset + '.')
    }
    node.children?.forEach(unique)
  }
  unique(root)
  const policy: Data = getNodeValue(root)
  const newline = text.includes('\r\n') ? '\r\n' : '\n'

  function render() {
    const edits: { pos: number, insert: string }[] = []
    function append(node: Node, next: Data) {
      const children = node.children ?? []
      const additions: string[] = []
      if (node.type === 'array') {
        for (const item of next.slice(children.length)) additions.push(stable(item, true))
      } else if (node.type === 'object') {
        const keys = new Set<string>()
        for (const entry of children) {
          const [key, value] = entry.children!
          keys.add(key.value)
          if (value.type === 'object' || value.type === 'array') append(value, next[key.value])
        }
        for (const key of Object.keys(next)) {
          if (!keys.has(key)) additions.push(JSON.stringify(key) + ': ' + stable(next[key], true))
        }
      }
      if (!additions.length) return
      const end = node.offset + node.length - 1
      const last = children.at(-1)
      const after = last ? last.offset + last.length : node.offset + 1
      const tail = text.slice(after, end)
      if (last && !stripComments(tail).includes(',')) edits.push({ pos: after, insert: ',' })
      const indent = text.slice(text.lastIndexOf('\n', node.offset) + 1, node.offset).match(/^[ \t]*/)?.[0] ?? ''
      const pad = indent + (indent.includes('\t') ? '\t' : '  ')
      const insert = additions.join(',' + newline + pad)
      const line = tail.match(/\r?\n[ \t]*$/)?.[0]
      edits.push(line ? { pos: end - line.length, insert: newline + pad + insert } :
        { pos: end, insert: last ? ' ' + additions.join(', ') : additions.join(', ') })
    }
    append(root!, policy)
    let candidate = text
    // A comma and a value can be inserted at the same offset.
    for (const { pos, insert } of edits.reverse().sort((a, b) => b.pos - a.pos))
      candidate = candidate.slice(0, pos) + insert + candidate.slice(pos)
    check(stable(policyDocument(candidate).policy) === stable(policy),
      'Could not preserve the original Tailscale policy. No policy changes were submitted.')
    return candidate
  }
  return { policy, render }
}
