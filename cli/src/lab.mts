import { isIPv4 } from 'node:net'
import { allReads, check, decode, domainPattern, IO, isId, readDomain, repoPattern, sha256, Stop, type Data } from './io.mts'
import { GitHub } from './github.mts'
import { requireTarget } from './repository.mts'
import { dedicated, metadata, op, opId, readField } from './vault.mts'

export const hostName = /^[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/
export const vmName = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
export const vmId = /^[1-9]\d{2,8}$/
export const inTailnet = (address: string) => isIPv4(address) && /^100\./.test(address) &&
  Number(address.split('.')[1]) >= 64 && Number(address.split('.')[1]) <= 127

export interface Host {
  name: string
  generation: number
  state: string
  address?: string
  ca?: string
}

export interface Guest {
  id: number
  name: string
  status: string
  host: string
  type: 'qemu' | 'lxc'
  vcpus: number
  memoryBytes: number
  uptime: number
  locked: boolean
}

// Never send injected credentials to a domain taken from an arbitrary checkout.
// For the owner, GitHub's repository variable is the authority. A scoped agent
// can use a separately pinned domain and avoid GitHub and the vault entirely.
export class Lab {
  io: IO
  domain: string
  repo?: string
  private token?: Promise<string>
  private inventory?: Host[]
  private scoped: boolean
  private github?: GitHub
  private binding?: Promise<{ vault: string, recovery: string }>
  private readerItems?: Promise<Data[]>
  private pdmReader = 0
  private readerCache = new Map<string, Promise<string>>()

  static async open(io: IO, repo?: string) {
    const domain = process.env.HOMELAB_DOMAIN
    const injected = process.env.HOMELAB_OPERATIONS_TOKEN || process.env.OPERATIONS_TOKEN
    const scoped = injected || process.env.HOMELAB_PVE_READERS || process.env.HOMELAB_PDM_READER
    check(!scoped || domain, 'Set HOMELAB_DOMAIN explicitly when supplying operations or reader credentials.')
    repo ||= process.env.HOMELAB_REPO
    if (repo) {
      check(repoPattern.test(repo), 'Use owner/repository for --repo.')
      io.repoFlag = ' --repo ' + repo
    }
    let selected = domain, github: GitHub | undefined
    if (!selected) {
      const target = await requireTarget(io, repo)
      github = new GitHub(io, target)
      repo = target.repo
      try { selected = (await github.api('actions/variables/LAB_DOMAIN')).value }
      catch (error) {
        const detail = io.diagnostics.capture('Read LAB_DOMAIN', error)
        check(false, 'Could not read LAB_DOMAIN from GitHub. Run homelab doctor' + io.repoFlag + ' or homelab init' + io.repoFlag + ' first.\n' + detail)
      }
      check(!target.local || readDomain(io.cwd).trim() === selected,
        'Local config/domain does not match GitHub LAB_DOMAIN. Check your repository and run homelab init.')
    }
    check(typeof selected === 'string' && domainPattern.test(selected), 'Invalid lab domain. Run homelab init to configure it.')
    io.diagnostics.event('lab', { domain: selected, source: domain ? 'HOMELAB_DOMAIN' : 'GitHub LAB_DOMAIN' })
    const lab = new Lab(io, selected, repo, !!scoped, injected)
    lab.github = github
    return lab
  }

  private constructor(io: IO, domain: string, repo: string | undefined, scoped: boolean, token?: string) {
    this.io = io
    this.domain = domain
    this.repo = repo
    this.scoped = scoped
    if (token) this.token = Promise.resolve(token)
  }

  private async repository() {
    return this.github ??= new GitHub(this.io, await requireTarget(this.io, this.repo))
  }

  // Explain a feature that is off before looking up logins it would have
  // created. Scoped agents have no GitHub access, so owner() checks later.
  async requireFeature(feature: string, switches: string[]) {
    if (this.scoped) return
    const rows = await (await this.repository()).list('actions/variables', 'variables')
    const off = switches.filter(flag => !rows.some(row => row.name === flag && row.value === 'true'))
    check(!off.length, `${feature} disabled for this lab. GitHub repository variable${off.length > 1 ? 's' : ''} ${off.join(' and ')} must be true, ` +
      'followed by a Deploy on main.')
  }

  async owner(workflow: string, switches: string[]) {
    const gh = await (await this.repository()).owner()
    check(gh.variables.LAB_DOMAIN === this.domain, 'Refusing to dispatch to a different lab.')
    for (const flag of switches) check(gh.variables[flag] === 'true', flag + ' is disabled in this repository.')
    await gh.checkWorkflow(workflow)
    return gh
  }

  private ownerVaults() {
    return this.binding ??= this.readBinding().catch(error => {
      this.binding = undefined
      throw error
    })
  }

  private async readBinding() {
    check(!this.scoped, 'Supply the required scoped reader or operations token. Owner vault access is disabled in scoped mode.')
    const gh = await this.repository()
    const variables: Record<string, string> = {}
    for (const path of ['actions', 'environments/production'])
      for (const { name, value } of await gh.list(path + '/variables', 'variables')) variables[name] = value
    check(variables.LAB_DOMAIN === this.domain, 'Check the selected GitHub repository and domain.')
    const vault = dedicated(variables.OP_VAULT || this.domain)
    // A fork can point at an arbitrary zone and name somebody else's vault.
    // Verify the owner's private setup receipt before reading any passwords.
    const item = await op(this.io, ['item', 'get', metadata, '--vault', vault, '--reveal'])
    const receipt = decode(readField(item, 'receipts'), 'Check the private setup receipt in 1Password.')
    check(item.title === metadata && (item.state ?? 'ACTIVE') === 'ACTIVE' &&
      receipt.target.repo.toLowerCase() === gh.repo.toLowerCase() && receipt.target.domain === this.domain &&
      opId.test(item.vault.id) && receipt.binding.lab === item.vault.id &&
      opId.test(receipt.binding.recovery) && receipt.binding.recovery === variables.RECOVERY_VAULT_ID,
      'The lab domain, repository or vault differs from the private setup receipt.')
    return { vault: item.vault.id, recovery: receipt.binding.recovery }
  }

  async enrollmentClient() {
    const { vault } = await this.ownerVaults()
    const token = await this.io.run('op', ['read', `op://${vault}/deploy-token/password`],
      { reason: 'Unlock 1Password and check the deploy-token login for this lab.' })
    check(token && !/\s/.test(token), 'Missing deployment credential in 1Password.')
    const host = 'enroll.' + this.domain
    const status = 'Basic ' + Buffer.from('lab:' + sha256(token + ':status')).toString('base64')
    return {
      diagnostics: () => this.io.request(host, '/diagnostics', {
        bearer: token, reason: 'Could not read private diagnostics. Check the deployed enrollment Worker and owner access.',
      }),
      read: () => this.io.request(host, '/status', {
        headers: { Accept: 'application/json', Authorization: status },
        reason: 'Could not reach the enrollment Worker. Check the deployed Worker, login and lab DNS.',
      }),
      set: (open: boolean, approved?: Data[]) => this.io.request(host, open ? '/open' : '/close', {
        method: 'POST', bearer: token, headers: { Accept: 'application/json' }, ...(open && { data: { approved } }),
        reason: 'Enrollment change unconfirmed. Run homelab enrollment status' + this.io.repoFlag + ' before retrying.',
      }),
    }
  }

  async worker(path: 'alerts' | 'inventory' | 'history' | 'request-restore', data?: Data) {
    if (!this.token) {
      const { vault } = await this.ownerVaults()
      this.token ??= this.io.run('op', ['read', `op://${vault}/monitoring/password`],
        { reason: 'Unlock 1Password and check the monitoring login or provide a scoped operations token.' })
    }
    const token = await this.token
    check(token && !/\s/.test(token), 'Missing monitoring credential.')
    return this.io.request('enroll.' + this.domain, '/' + path, {
      method: data === undefined ? 'GET' : path === 'alerts' ? 'PUT' : 'POST', data, bearer: token,
      // The Worker answers 409 to every read while monitoring is off.
      ...(path === 'alerts' && data === undefined && { absent: [409] }),
      reason: path === 'alerts' ? 'Could not read alerts. Check the deployed Worker and your token.' :
        'Could not reach the enrollment Worker. Check the deployed Worker and your token.',
    })
  }

  async hosts(): Promise<Host[]> {
    if (!this.inventory) {
      const { domain, hosts } = await this.worker('inventory')
      check(domain === this.domain && Array.isArray(hosts) &&
        hosts.every(h => typeof h.name === 'string' && hostName.test(h.name) && isId(h.generation) &&
          ['pending', 'answered', 'registered', 'joined', 'verified'].includes(h.state)) &&
        new Set(hosts.map(h => h.name)).size === hosts.length, 'Invalid enrollment inventory.')
      this.inventory = hosts
    }
    return this.inventory
  }

  async host(name: string) {
    const host = (await this.hosts()).find(row => row.name === name)
    check(host, 'Unknown host. Run homelab host list' + this.io.repoFlag + ' to see available hosts.')
    check(host.state === 'verified', 'This host has not finished enrollment for its current generation.')
    return host
  }

  // Rebuilding the management VM issues a new login and leaves the old one in
  // the vault. Number them from the newest, so pdm() can skip a retired login.
  private reader(host?: Host, index = 0) {
    const user = host ? 'homelab-agent@pve!g' + host.generation : 'operations@pdm!agent'
    const key = host ? host.name + ':g' + host.generation : 'pdm' + (index ? '#' + index : '')
    const cached = this.readerCache.get(key)
    if (cached) return cached
    const auth = this.readCredential(key, user, host, index).catch(error => {
      this.readerCache.delete(key)
      throw error
    })
    this.readerCache.set(key, auth)
    return auth
  }

  private async readCredential(key: string, user: string, host?: Host, index = 0) {
    const supplied = host ? process.env.HOMELAB_PVE_READERS : process.env.HOMELAB_PDM_READER
    let value: string
    if (supplied !== undefined) {
      value = host ? decode(supplied, 'HOMELAB_PVE_READERS must be a JSON object.')[key] : supplied
    } else {
      const { recovery: vault } = await this.ownerVaults()
      const rows = await (this.readerItems ??= op(this.io, ['item', 'list', '--vault', vault, '--include-archive']))
      const found = rows.filter((r: Data) => host ? r.title === `Proxmox ${host.name} ${user}` :
        /^Proxmox management reader [a-f0-9]{32}$/.test(r.title))
      const matches = found.filter((r: Data) => (r.state ?? 'ACTIVE') === 'ACTIVE')
        .sort((a: Data, b: Data) => String(b.created_at ?? '').localeCompare(String(a.created_at ?? '')))
      if (index && index >= matches.length) throw new Stop('Datacenter Manager refused every saved read-only login. Run Deploy on main to issue a new one.')
      const subject = host ? 'read-only Proxmox login for ' + host.name + ' generation ' + host.generation : 'read-only Datacenter Manager login'
      if (!matches.length) throw new Stop(found.length ?
        `The ${subject} is archived in the recovery vault. Restore it in 1Password, then retry.` :
        `The recovery vault has no ${subject}. ` + (host ? 'Deploy creates it on a verified host. Check the latest Deploy run on main, then retry.' :
          'Deploy creates it with the management VM once LAB_PLATFORM is on.'))
      check(!host || matches.length === 1, `The recovery vault has ${matches.length} copies of the ${subject}. Keep only the current one in 1Password.`)
      const row = matches[index]
      check(opId.test(row.id), 'Unexpected Proxmox reader identity.')
      const item = await op(this.io, ['item', 'get', row.id, '--vault', vault, '--reveal'])
      check(item.id === row.id && item.title === row.title && item.vault.id === vault &&
        (item.state ?? 'ACTIVE') === 'ACTIVE' && readField(item, 'username') === user,
        'Unexpected Proxmox reader identity.')
      value = readField(item, 'password')
    }
    check(typeof value === 'string' && /^[a-zA-Z0-9_-]{24,128}$/.test(value), 'Missing or invalid read-only credential for ' + key + '.')
    return host ? `PVEAPIToken=${user}=${value}` : `PDMAPIToken ${user}:${value}`
  }

  async pdm(path: string) {
    for (;;) {
      const index = this.pdmReader
      const result = await this.io.request('home.' + this.domain, '/api2/json/' + path, {
        headers: { Authorization: await this.reader(undefined, index) },
        ...(process.env.HOMELAB_PDM_READER === undefined && { absent: [401] }),
        reason: 'Could not reach Proxmox Datacenter Manager. Check the tailnet, dashboard and reader token.',
      })
      if (result) {
        check(Array.isArray(result.data), 'Invalid Datacenter Manager response.')
        return result.data as Data[]
      }
      // A concurrent request may have moved on already.
      if (this.pdmReader === index) this.pdmReader++
    }
  }

  async pve(host: Host, path: string) {
    check(host.state === 'verified' && host.address && inTailnet(host.address) &&
      host.ca?.startsWith('-----BEGIN CERTIFICATE-----'), 'No verified tailnet address and CA for ' + host.name + '.')
    const result = await this.io.request(host.name + '.' + this.domain, `/api2/json/nodes/${host.name}/${path}`, {
      port: 8006, address: host.address, ca: host.ca, headers: { Authorization: await this.reader(host) },
      reason: 'Could not reach Proxmox on ' + host.name + '. Check Tailscale, enrollment, TLS and read-only access.',
    })
    check(result.data !== null && typeof result.data === 'object', 'Invalid Proxmox response.')
    return result.data
  }

  async guests(host: Host, containers = false): Promise<Guest[]> {
    const kinds = containers ? ['qemu', 'lxc'] as const : ['qemu'] as const
    const groups = await allReads(kinds.map(async type => {
      const rows: Data[] = await this.pve(host, type)
      check(Array.isArray(rows), 'Missing guest list from Proxmox.')
      return rows.filter(row => !row.template).map(row => {
        check(vmId.test(String(row.vmid)) && isId(row.vmid) && vmName.test(row.name ?? '') &&
          typeof row.status === 'string', 'Unidentified guest in Proxmox inventory.')
        return { host: host.name, id: row.vmid, name: row.name, type, status: row.status,
          vcpus: row.cpus, memoryBytes: row.maxmem, uptime: row.uptime, locked: !!row.lock }
      })
    }))
    return groups.flat()
  }

  async vms(name?: string) {
    const hosts = name ? [await this.host(name)] : (await this.hosts()).filter(h => h.state === 'verified')
    return (await allReads(hosts.map(h => this.guests(h)))).flat()
  }

  async vm(selector: string, name?: string) {
    const rows = (await this.vms(name)).filter(vm => vm.name === selector || String(vm.id) === selector)
    check(rows.length, 'VM not found. Run homelab vm list' + this.io.repoFlag + ' or pass --host.')
    check(rows.length === 1, 'Ambiguous VM. Pass --host and a numeric VM ID.')
    return rows[0]
  }
}
