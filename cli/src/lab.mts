import { isIPv4 } from 'node:net'
import { check, decode, domainPattern, IO, isId, readDomain, repoPattern, sha256, type Data } from './io.mts'
import { GitHub } from './github.mts'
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
  private token?: string
  private inventory?: Host[]
  private scoped: boolean
  private binding?: { vault: string, recovery: string }
  private readerItems?: Data[]
  private readerCache = new Map<string, string>()

  constructor(io: IO, repo?: string) {
    this.io = io
    const domain = process.env.HOMELAB_DOMAIN
    const injected = process.env.HOMELAB_OPERATIONS_TOKEN || process.env.OPERATIONS_TOKEN
    const scoped = injected || process.env.HOMELAB_PVE_READERS || process.env.HOMELAB_PDM_READER
    check(!scoped || domain, 'Set HOMELAB_DOMAIN explicitly when supplying operations or reader credentials.')
    this.scoped = !!scoped
    this.repo = repo || process.env.HOMELAB_REPO
    if (this.repo) check(repoPattern.test(this.repo), 'Use owner/repository for --repo.')
    if (domain) {
      this.domain = domain
    } else {
      const local = !this.repo
      this.repo ||= io.checkout()
      try { this.domain = new GitHub(io, this.repo).api('actions/variables/LAB_DOMAIN').value }
      catch { check(false, 'Could not read LAB_DOMAIN from GitHub. Run homelab doctor or homelab init first.') }
      check(!local || readDomain(io.cwd).trim() === this.domain,
        'Local config/domain does not match GitHub LAB_DOMAIN. Check your fork and run homelab init.')
    }
    check(typeof this.domain === 'string' && domainPattern.test(this.domain), 'Invalid lab domain. Run homelab init to configure it.')
    this.token = injected
  }

  owner(workflow: string, switches: string[]) {
    this.repo ||= this.io.checkout()
    const gh = new GitHub(this.io, this.repo).owner()
    check(gh.variables.LAB_DOMAIN === this.domain, 'Refusing to dispatch to a different lab.')
    for (const flag of switches) check(gh.variables[flag] === 'true', flag + ' is disabled in this repository.')
    gh.checkWorkflow(workflow)
    return gh
  }

  private ownerVaults() {
    if (this.binding) return this.binding
    check(!this.scoped, 'Supply the required scoped reader or operations token. Owner vault access is disabled in scoped mode.')
    this.repo ||= this.io.checkout()
    const gh = new GitHub(this.io, this.repo)
    const variables = Object.fromEntries(['actions', 'environments/production'].flatMap(path =>
      gh.list(path + '/variables', 'variables').map(v => [v.name, v.value])))
    check(variables.LAB_DOMAIN === this.domain, 'Check the selected GitHub repository and domain.')
    const vault = dedicated(variables.OP_VAULT || this.domain)
    // A fork can point at an arbitrary zone and name somebody else's vault.
    // Verify the owner's private setup receipt before reading any passwords.
    const item = op(this.io, ['item', 'get', metadata, '--vault', vault, '--reveal'])
    const receipt = decode(readField(item, 'receipts'), 'Check the private setup receipt in 1Password.')
    check(item.title === metadata && (item.state ?? 'ACTIVE') === 'ACTIVE' &&
      receipt.target.repo.toLowerCase() === this.repo.toLowerCase() && receipt.target.domain === this.domain &&
      opId.test(item.vault.id) && receipt.binding.lab === item.vault.id &&
      opId.test(receipt.binding.recovery) && receipt.binding.recovery === variables.RECOVERY_VAULT_ID,
      'The lab domain, repository or vault differs from the private setup receipt.')
    this.binding = { vault: item.vault.id, recovery: receipt.binding.recovery }
    return this.binding
  }

  enrollmentClient() {
    const { vault } = this.ownerVaults()
    const token = this.io.run('op', ['read', `op://${vault}/deploy-token/password`],
      { reason: 'Unlock 1Password and check the deploy-token login for this lab.' })
    check(token && !/\s/.test(token), 'Missing deployment credential in 1Password.')
    const host = 'enroll.' + this.domain
    const status = 'Basic ' + Buffer.from('lab:' + sha256(token + ':status')).toString('base64')
    return {
      read: () => this.io.request(host, '/status', {
        headers: { Accept: 'application/json', Authorization: status },
        reason: 'Could not reach the enrollment Worker. Check the deployed Worker, login and lab DNS.',
      }),
      set: (open: boolean) => this.io.request(host, open ? '/open' : '/close', {
        method: 'POST', bearer: token, headers: { Accept: 'application/json' },
        reason: 'Enrollment change unconfirmed. Run homelab enrollment status before retrying.',
      }),
    }
  }

  async worker(path: 'alerts' | 'inventory' | 'history' | 'request-restore', data?: Data) {
    if (!this.token) {
      const { vault } = this.ownerVaults()
      this.token = this.io.run('op', ['read', `op://${vault}/monitoring/password`],
        { reason: 'Unlock 1Password and check the monitoring login or provide a scoped operations token.' })
    }
    check(this.token && !/\s/.test(this.token), 'Missing monitoring credential.')
    return this.io.request('enroll.' + this.domain, '/' + path, {
      method: data === undefined ? 'GET' : path === 'alerts' ? 'PUT' : 'POST', data, bearer: this.token,
      reason: 'Could not reach the enrollment Worker. Check LAB_MONITORING, the deployed Worker and your token.',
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
    check(host, 'Unknown host. Run homelab host list to see available hosts.')
    check(host.state === 'verified', 'This host has not finished enrollment for its current generation.')
    return host
  }

  private reader(host?: Host) {
    const user = host ? 'homelab-agent@pve!g' + host.generation : 'operations@pdm!agent'
    const key = host ? host.name + ':g' + host.generation : 'pdm'
    const cached = this.readerCache.get(key)
    if (cached) return cached
    const supplied = host ? process.env.HOMELAB_PVE_READERS : process.env.HOMELAB_PDM_READER
    let value: string
    if (supplied !== undefined) {
      value = host ? decode(supplied, 'HOMELAB_PVE_READERS must be a JSON object.')[key] : supplied
    } else {
      const { recovery: vault } = this.ownerVaults()
      const rows = this.readerItems ??= op(this.io, ['item', 'list', '--vault', vault, '--include-archive'])
      const matches = rows.filter((r: Data) => host ? r.title === `Proxmox ${host.name} ${user}` :
        /^Proxmox management reader [a-f0-9]{32}$/.test(r.title))
      check(matches.length === 1 && opId.test(matches[0].id) && (matches[0].state ?? 'ACTIVE') === 'ACTIVE',
        'No unique active Proxmox reader found. Supply the current read-only token or check host setup.')
      const item = op(this.io, ['item', 'get', matches[0].id, '--vault', vault, '--reveal'])
      check(item.id === matches[0].id && item.title === matches[0].title && item.vault.id === vault &&
        (item.state ?? 'ACTIVE') === 'ACTIVE' && readField(item, 'username') === user,
        'Unexpected Proxmox reader identity.')
      value = readField(item, 'password')
    }
    check(typeof value === 'string' && /^[a-zA-Z0-9_-]{24,128}$/.test(value), 'Missing or invalid read-only credential for ' + key + '.')
    const auth = host ? `PVEAPIToken=${user}=${value}` : `PDMAPIToken ${user}:${value}`
    this.readerCache.set(key, auth)
    return auth
  }

  async pdm(path: string) {
    const result = await this.io.request('home.' + this.domain, '/api2/json/' + path, {
      headers: { Authorization: this.reader() }, reason: 'Could not reach Proxmox Datacenter Manager. Check the tailnet, dashboard and reader token.',
    })
    check(Array.isArray(result.data), 'Invalid Datacenter Manager response.')
    return result.data as Data[]
  }

  async pve(host: Host, path: string) {
    check(host.state === 'verified' && host.address && inTailnet(host.address) &&
      host.ca?.startsWith('-----BEGIN CERTIFICATE-----'), 'No verified tailnet address and CA for ' + host.name + '.')
    const result = await this.io.request(host.name + '.' + this.domain, `/api2/json/nodes/${host.name}/${path}`, {
      port: 8006, address: host.address, ca: host.ca, headers: { Authorization: this.reader(host) },
      reason: 'Could not reach Proxmox on ' + host.name + '. Check Tailscale, enrollment, TLS and read-only access.',
    })
    check(result.data !== null && typeof result.data === 'object', 'Invalid Proxmox response.')
    return result.data
  }

  async guests(host: Host, containers = false): Promise<Guest[]> {
    const kinds = containers ? ['qemu', 'lxc'] as const : ['qemu'] as const
    const groups = await Promise.all(kinds.map(async type => {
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
    return (await Promise.all(hosts.map(h => this.guests(h)))).flat()
  }

  async vm(selector: string, name?: string) {
    const rows = (await this.vms(name)).filter(vm => vm.name === selector || String(vm.id) === selector)
    check(rows.length, 'VM not found. Run homelab vm list or pass --host.')
    check(rows.length === 1, 'Ambiguous VM. Pass --host and a numeric VM ID.')
    return rows[0]
  }
}
