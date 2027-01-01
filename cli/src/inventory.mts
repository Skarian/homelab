import { spawnSync } from 'node:child_process'
import { allReads, check, childEnv, executable, install, isId, usage, type Data } from './io.mts'
import { Lab, vmName, type Guest, type Host } from './lab.mts'
import { badge, duration, fields, gib, heading, section, table, type Result } from './output.mts'

export async function hosts(lab: Lab): Promise<Result> {
  const list = (await lab.hosts()).map(({ name, generation, state }) => ({ name, generation, state }))
  return {
    data: { hosts: list },
    text: table(
      ['HOST', 'GEN', 'ENROLLMENT'],
      list.map(h => [h.name, h.generation, h.state === 'verified' ? badge(h.state, 'good') : badge(h.state, 'warn')]),
      'No hosts are listed in hosts.json yet. Add a host and deploy to enroll your first machine.',
    ),
  }
}

const guestTable = (guests: Guest[], empty = 'No VMs found.') => table(
  ['HOST', 'TYPE', 'ID', 'NAME', 'STATUS', 'VCPU', 'RAM'],
  guests.map(g => [
    g.host, g.type, g.id, g.name,
    g.status === 'running' ? badge(g.status, 'good') : badge(g.status, 'muted'),
    g.vcpus, gib(g.memoryBytes),
  ]),
  empty,
)

export async function vms(lab: Lab, host?: string): Promise<Result> {
  const list = await lab.vms(host)
  const empty = host ? `No VMs on ${host} yet.` : 'No VMs found on verified hosts yet.'
  return { data: { vms: list }, text: guestTable(list, empty) }
}

export async function inspectHost(lab: Lab, name: string): Promise<Result> {
  const host = await lab.host(name)
  const [node, guests] = await allReads([lab.pve(host, 'status'), lab.guests(host, true)])
  const info = { name, generation: host.generation, address: host.address, uptime: node.uptime,
    cpu: node.cpuinfo.model, threads: node.cpuinfo.cpus, memoryBytes: node.memory.total, kernel: node.kversion }
  return {
    data: { ...info, guests },
    text: [
      heading(`Host ${name}`, `generation ${host.generation} · ${host.address}`),
      fields({
        CPU: info.cpu,
        Threads: info.threads,
        RAM: gib(info.memoryBytes),
        Kernel: info.kernel,
        Uptime: duration(info.uptime),
      }),
      section('Guests', [guestTable(guests, `No VMs or containers on ${name} yet.`)]),
    ].join('\n\n'),
  }
}

export async function inspectVm(lab: Lab, selector: string, name?: string): Promise<Result> {
  const vm = await lab.vm(selector, name)
  const host = await lab.host(vm.host)
  const root = 'qemu/' + vm.id
  const [config, pending] = await allReads([lab.pve(host, root + '/config'), lab.pve(host, root + '/pending')])
  // Only select hardware fields. PVE config can include SSH keys, passwords,
  // cloud-init data, custom arguments and free-form operator notes.
  const devices = Object.fromEntries(Object.entries(config).filter(([k]) =>
    /^(?:(?:scsi|virtio|sata|ide|hostpci|usb|net|unused)\d+|efidisk0|tpmstate0)$/.test(k)))
  const changes = pending.filter((p: Data) => 'pending' in p || p.delete).map((p: Data) => p.key)
  return {
    data: { ...vm, onBoot: !!config.onboot, devices, pending: changes },
    text: [
      heading(`VM ${vm.name}`, `ID ${vm.id} on ${vm.host}`),
      guestTable([vm]),
      section('Configuration', [fields({
        'Starts on boot': config.onboot ? 'yes' : 'no',
        'Pending changes': changes.length ? badge(changes.join(', '), 'warn') : 'none',
        ...devices,
      }, '  ')]),
    ].join('\n\n'),
  }
}

export async function ssh(lab: Lab, selector: string, args: Data): Promise<Result> {
  usage(lab.io.interactive, 'vm ssh requires an interactive terminal. Use vm inspect --json for scripts.')
  const vm = await lab.vm(selector, args.host)
  check(vm.status === 'running', `VM ${vm.name} is stopped. Start it first with homelab vm start ${vm.name}${lab.io.repoFlag}.`)
  const alias = args.alias ?? vm.name
  usage(vmName.test(alias) && (args.user === undefined || /^[a-z_][a-z0-9_-]{0,31}$/i.test(args.user)),
    'Use an SSH config alias and optional username without extra SSH flags.')
  const cmd = executable('ssh')
  check(cmd, install.ssh)
  lab.io.step(`Connecting to ${vm.name} (VM ${vm.id} on ${vm.host}) using SSH alias ${alias}...`)
  const result = spawnSync(cmd[0], ['-o', 'StrictHostKeyChecking=yes', ...(args.user ? ['-l', args.user] : []), '--', alias],
    { env: childEnv('ssh'), stdio: 'inherit' })
  if (result.error) throw result.error
  check(result.status === 0, 'SSH connection failed (' + (result.signal ?? 'exit ' + result.status) +
    '). Check your SSH config alias, known host key and guest login.')
  return { data: {}, text: '' }
}

export async function capacity(lab: Lab, name?: string): Promise<Result> {
  if (!name) {
    const rows = await lab.hosts()
    const pending = rows.filter(h => h.state !== 'verified').map(h => h.name)
    const verified = rows.filter(h => h.state === 'verified')
    const results = await allReads(verified.map(h => capacity(lab, h.name)))
    const lines = results.map(r => r.text)
    if (pending.length) lines.push(section('Awaiting verification', ['  ' + pending.join(', ')]))
    return {
      data: { hosts: results.map(r => r.data), pending },
      text: lines.join('\n\n') || 'No hosts are enrolled yet. Add a host and deploy to see capacity.',
    }
  }
  const host = await lab.host(name)
  const [node, stores, guests] = await allReads([lab.pve(host, 'status'), lab.pve(host, 'storage'), lab.guests(host, true)])
  const core = node.cpuinfo.cpus, ram = node.memory.total, reserve = 2 * 1024 ** 3
  check(isId(core) && isId(ram), 'Could not read complete capacity figures from Proxmox.')
  let cpu = 0, memory = 0
  for (const guest of guests) {
    const config = await lab.pve(host, `${guest.type}/${guest.id}/config`)
    const cores = Number(config.cores ?? 1) * Number(config.sockets ?? 1)
    const bytes = Number(config.memory ?? 0) * 1024 ** 2
    check(isId(guest.vcpus) && isId(cores) && isId(guest.memoryBytes) && Number.isSafeInteger(bytes) && bytes >= 0,
      'Incomplete guest allocation data. Confirm capacity through Deploy.')
    cpu += Math.max(guest.vcpus, cores)
    memory += Math.max(guest.memoryBytes, bytes)
  }
  const storage = stores.map((s: Data) => ({ name: s.storage, type: s.type, active: !!s.active,
    totalBytes: s.total, physicalFreeBytes: s.avail, allocatableBytes: null }))
  const data = { host: name, vcpus: { total: core, committed: cpu, remaining: core - cpu },
    memoryBytes: { total: ram, committed: memory, reserve, remaining: ram - reserve - memory }, storage }
  const note = 'Storage shows physical free space on disk. Only Deploy can verify thin-provisioned volume commitments and reserves.'
  return {
    data: { ...data, note },
    text: [
      heading(name, 'includes running and stopped guests'),
      table(['RESOURCE', 'TOTAL', 'ALLOCATED', 'RESERVED', 'FREE'], [
        ['vCPU', core, cpu, 0, core - cpu],
        ['RAM', gib(ram), gib(memory), gib(reserve), gib(ram - reserve - memory)],
      ]),
      table(['STORE', 'TYPE', 'STATE', 'TOTAL', 'PHYSICAL FREE'], storage.map((s: Data) =>
        [s.name, s.type, s.active ? badge('active', 'good') : badge('inactive', 'muted'), gib(s.totalBytes), gib(s.physicalFreeBytes)])),
      note,
    ].join('\n\n'),
  }
}

export async function devices(lab: Lab, name: string): Promise<Result> {
  const host: Host = await lab.host(name)
  const requests = [
    ['disks', 'Disks', 'disks/list',
      ['devpath', 'model', 'serial', 'size', 'type', 'health', 'used'],
      ['DEVICE', 'MODEL', 'SERIAL', 'SIZE', 'TYPE', 'HEALTH', 'USED']],
    ['network', 'Network interfaces', 'network',
      ['iface', 'type', 'active', 'bridge_ports', 'address', 'address6'],
      ['INTERFACE', 'TYPE', 'ACTIVE', 'BRIDGE PORTS', 'IPV4', 'IPV6']],
    ['pci', 'PCI devices', 'hardware/pci?pci-class-blacklist=',
      ['id', 'vendor', 'device', 'subsystem_vendor', 'subsystem_device', 'device_name', 'iommugroup'],
      ['SLOT', 'VENDOR', 'DEVICE', 'SUBVENDOR', 'SUBDEVICE', 'NAME', 'IOMMU']],
  ] as const
  const results: Data = {}, unavailable: string[] = [], sections: string[] = []
  for (const [category, title, path, keys, labels] of requests) {
    let rows
    try { rows = await lab.pve(host, path) }
    catch (error) {
      lab.io.diagnostics.capture('Read ' + category + ' on ' + host.name, error)
      unavailable.push(category)
      continue
    }
    check(Array.isArray(rows), 'Unexpected hardware inventory from Proxmox.')
    results[category] = rows.map(row => Object.fromEntries(keys.map(k => [k, row[k] ?? null])))
    sections.push(section(title, [
      table([...labels], rows.map(row => keys.map(k => k === 'size' ? gib(row[k]) : row[k])), `No ${title.toLowerCase()} found.`),
    ]))
  }
  check(sections.length, 'No device inventory available. Check Proxmox reader access and connectivity.')
  // Proxmox requires Sys.Modify to list USB devices. The reader never has it.
  sections.push(section('USB devices', ['Proxmox shows these to root only. Run',
    `  ssh root@${name}.${lab.domain} pvesh get /nodes/${name}/hardware/usb`]))
  unavailable.push('usb')
  if (unavailable.length > 1) sections.push('Unavailable with current access  ' + unavailable.slice(0, -1).join(', '))
  return { data: { host: name, ...results, unavailable }, text: sections.join('\n\n') }
}
