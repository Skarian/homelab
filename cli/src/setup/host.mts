import { reviewReads } from '../doctor.mts'
import { GitHub } from '../github.mts'
import { check, decode, IO, isId, Stop, usage, type Data } from '../io.mts'
import { hostName } from '../lab.mts'
import type { Result } from '../output.mts'
import { launchCopy as copy } from './launch-copy.mts'

const reserved = ['enroll', 'home', 'management', 'backup', 'trial']
const sha = /^[0-9a-f]{40}$/
export const validHost = (name: string) => hostName.test(name) && !reserved.includes(name)

export async function inventory(gh: GitHub, revision: string) {
  check(sha.test(revision), 'GitHub did not return a commit ID.')
  const file = await gh.api('contents/hosts.json?ref=' + revision)
  check(file?.encoding === 'base64' && file.type === 'file' && !file.target && !file.submodule_git_url &&
    typeof file.content === 'string', 'GitHub did not return hosts.json from the selected commit.')
  const source = Buffer.from(file.content, 'base64').toString('utf8')
  const hosts: Record<string, Data> = decode(source, 'Check the JSON in hosts.json on GitHub.')
  check(hosts && typeof hosts === 'object' && !Array.isArray(hosts) &&
    Object.entries(hosts).every(([name, entry]) => validHost(name) && isId(entry?.generation)),
    'Check host names and generations in hosts.json on GitHub.')
  return { source, hosts }
}

export async function firstHost(gh: GitHub, revision: string) {
  const { hosts } = await inventory(gh, revision)
  const names = Object.keys(hosts)
  const host = names[0]
  check(names.length > 0, 'First deployment needs exactly one new host. Run homelab host add NAME, merge the proposal and rerun homelab preflight.')
  check(names.length === 1 && hosts[host].generation === 1 && hosts[host].replace_generation == null,
    'First deployment needs exactly one new host at generation 1. Check hosts.json on main before running homelab preflight.')
  return host
}

// Use an isolated branch on the authenticated owner's fork. Never stage local
// changes, update an existing ref, merge, or change a declared generation.
export async function addHost(io: IO, name: string, args: Data): Promise<Result> {
  usage(validHost(name), 'Choose a unique lowercase host name up to 63 letters, digits or dashes. Start with a letter. The names enroll, home, management, backup and trial are reserved.')
  const preview = !!args['dry-run']
  const command = 'homelab host add ' + name + (preview ? ' --dry-run' : '')
  const repo = await io.checkout()
  await reviewReads(io, 'providers', `Check your GitHub identity, repository settings, main inventory and existing proposals in ${repo}.`,
    args['allow-providers'], command, 'Check GitHub for this host?', 'Host inventory')
  const gh = await new GitHub(io, repo).owner()
  const base = await gh.api('commits/main')
  const { source, hosts } = await inventory(gh, base.sha)
  const data = { repo: gh.repo, host: name, base: base.sha }
  if (Object.hasOwn(hosts, name)) return { data: { ...data, declared: true }, text: copy.existing(name) }
  check(!Object.values(hosts).some(h => h.alias === name), 'This name is already used as a host alias.')
  const branch = 'homelab-add-' + name
  const ref = 'refs/heads/' + branch
  const title = 'Add ' + name + ' to the enrollment inventory'
  const query = new URLSearchParams({ state: 'open', head: gh.login + ':' + branch, base: 'main' })
  const existing = await gh.api('pulls?' + query)
  check(Array.isArray(existing) && existing.length <= 1, 'Check the existing host proposals on GitHub.')
  function proposal(pr: Data) {
    check(isId(pr.number) && pr.base?.ref === 'main' && pr.head?.repo?.full_name === gh.repo && pr.head.ref === branch,
      'Could not verify the host proposal. Check the pull requests on GitHub.')
    const url = `https://github.com/${gh.repo}/pull/${pr.number}`
    return { data: { ...data, url }, text: copy.proposed(url) }
  }
  const refs = await gh.api('git/matching-refs/heads/' + branch)
  check(Array.isArray(refs), 'Could not check the host proposal branch.')
  const found = refs.find(r => r.ref === ref)
  const newline = source.includes('\r\n') ? '\r\n' : '\n'
  const added = `  "${name}": { "generation": 1 }`
  const content = source.slice(0, source.lastIndexOf('}')).trimEnd() +
    (Object.keys(hosts).length ? ',' : '') + newline + added + newline + '}' + newline
  let head = found?.object?.sha
  if (found) {
    const conflict = `The branch ${branch} already exists. Check it on GitHub before continuing.`
    check(found.object.type === 'commit' && sha.test(head), conflict)
    const commit = await gh.api('commits/' + head)
    check(commit.parents?.length === 1 && commit.parents[0]?.sha === base.sha &&
      commit.files?.length === 1 && commit.files[0].filename === 'hosts.json' &&
      (await inventory(gh, head)).source === content, conflict)
  }
  if (existing.length) {
    check(found && existing[0].head?.sha === head, 'The existing host proposal changed. Check its diff on GitHub.')
    return proposal(existing[0])
  }
  const plan = copy.addPlan(gh.repo, name) + '\n\n' + added
  if (preview) return { data: { ...data, branch, generation: 1 }, text: plan }
  if (!io.interactive) throw new Stop('Review the host proposal in an interactive terminal.', 'input_required', 3)
  io.note(plan, 'First install')
  await io.confirm(copy.addConfirm, { active: 'Yes, propose', inactive: 'No, cancel' })
  return io.working('Preparing the host proposal on GitHub...', async () => {
    check((await gh.api('commits/main')).sha === base.sha, 'The main branch changed. Review the host proposal again.')
    if (!head) {
      const baseTree = base.commit?.tree?.sha
      check(sha.test(baseTree), 'Could not verify the main tree on GitHub.')
      const tree = await gh.api('git/trees', 'POST', { base_tree: baseTree,
        tree: [{ path: 'hosts.json', mode: '100644', type: 'blob', content }] })
      check(sha.test(tree.sha), 'GitHub did not confirm the new inventory tree.')
      const commit = await gh.api('git/commits', 'POST', { message: title, tree: tree.sha, parents: [base.sha] })
      check(sha.test(commit.sha), 'GitHub did not confirm the inventory commit.')
      head = commit.sha
      const created = await gh.api('git/refs', 'POST', { ref, sha: head })
      check(created.ref === ref && created.object?.sha === head, 'Check the host proposal branch on GitHub.')
    }
    const pr = await gh.api('pulls', 'POST', { title, head: branch, base: 'main',
      body: `Declare ${name} for its first install at generation 1. No VM is assigned yet.` })
    check(pr.head?.sha === head, 'The host branch changed. Review the diff on GitHub before merging.')
    return proposal(pr)
  })
}
