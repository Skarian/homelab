import { spawnSync } from 'node:child_process'
import { check, childEnv, executable, install, isId, usage, type Data } from './io.mts'
import { Lab, vmName, type Guest, type Host } from './lab.mts'
import { fields, gib, table, type Result } from './output.mts'

export async function hosts(lab: Lab): Promise<Result> {
  const hosts = (await lab.hosts()).map(({ name, generation, state }) => ({ name, generation, state }))
  return { data: { hosts }, text: table(['HOST', 'GEN', 'ENROLLMENT'], hosts.map(h => [h.name, h.generation, h.state])) }
}

const guestTable = (guests: Guest[]) => table(['HOST', 'TYPE', 'ID', 'NAME', 'STATUS', 'VCPU', 'RAM'],
  guests.map(g => [g.host, g.type, g.id, g.name, g.status, g.vcpus, gib(g.memoryBytes)]))

export async function vms(lab: Lab, host?: string): Promise<Result> {
  const vms = await lab.vms(host)
  return { data: { vms }, text: guestTable(vms) }
}

export async function inspectHost(lab: Lab, name: string): Promise<Result> {
  const host = await lab.host(name)
  const [node, guests] = await Promise.all([lab.pve(host, 'status'), lab.guests(host, true)])
  const info = { name, generation: host.generation, address: host.address, uptime: node.uptime,
    cpu: node.cpuinfo.model, threads: node.cpuinfo.cpus, memoryBytes: node.memory.total, kernel: node.kversion }
  return { data: { ...info, guests }, text: fields({ Host: name, Generation: host.generation, Address: host.address,
    CPU: info.cpu, Threads: info.threads, RAM: gib(info.memoryBytes), Kernel: info.kernel, 'Uptime (seconds)': info.uptime }) +
    '\n\n' + guestTable(guests) }
}

export async function inspectVm(lab: Lab, selector: string, name?: string): Promise<Result> {
  const vm = await lab.vm(selector, name)
  const host = await lab.host(vm.host)
  const root = 'qemu/' + vm.id
  const [config, pending] = await Promise.all([lab.pve(host, root + '/config'), lab.pve(host, root + '/pending')])
  // Only select hardware fields. PVE config can include SSH keys, passwords,
  // cloud-init data, custom arguments and free-form operator notes.
  const devices = Object.fromEntries(Object.entries(config).filter(([k]) =>
    /^(?:(?:scsi|virtio|sata|ide|hostpci|usb|net|unused)\d+|efidisk0|tpmstate0)$/.test(k)))
  const changes = pending.filter((p: Data) => 'pending' in p || p.delete).map((p: Data) => p.key)
  return { data: { ...vm, onBoot: !!config.onboot, devices, pending: changes }, text: guestTable([vm]) +
    '\n\n' + fields({ 'Boot with host': config.onboot ? 'yes' : 'no', Pending: changes.join(', ') || 'none', ...devices }) }
}

export async function ssh(lab: Lab, selector: string, args: Data): Promise<Result> {
  usage(lab.io.interactive, 'vm ssh opens an interactive terminal. Use vm inspect --json for automation.')
  const vm = await lab.vm(selector, args.host)
  check(vm.status === 'running', 'Start this VM before connecting.')
  const alias = args.alias ?? vm.name
  usage(vmName.test(alias) && (args.user === undefined || /^[a-z_][a-z0-9_-]{0,31}$/i.test(args.user)),
    'Use an SSH alias and an optional username without SSH options.')
  const cmd = executable('ssh')
  check(cmd, install.ssh)
  lab.io.log(`Connecting to SSH alias ${alias} for ${vm.host}/${vm.name} (${vm.id}).`)
  const result = spawnSync(cmd[0], ['-o', 'StrictHostKeyChecking=yes', ...(args.user ? ['-l', args.user] : []), '--', alias],
    { env: childEnv('ssh'), stdio: 'inherit' })
  check(result.status === 0, 'SSH exited unsuccessfully. Check your alias, host key and guest login.')
  return { data: {}, text: '' }
}

export async function capacity(lab: Lab, name?: string): Promise<Result> {
  if (!name) {
    const rows = await lab.hosts()
    const pending = rows.filter(h => h.state !== 'verified').map(h => h.name)
    const verified = rows.filter(h => h.state === 'verified')
    const results = await Promise.all(verified.map(h => capacity(lab, h.name)))
    const lines = results.map(r => r.text)
    if (pending.length) lines.push('Awaiting verification  ' + pending.join(', '))
    return { data: { hosts: results.map(r => r.data), pending }, text: lines.join('\n\n') || 'No hosts declared.' }
  }
  const host = await lab.host(name)
  const [node, stores, guests] = await Promise.all([lab.pve(host, 'status'), lab.pve(host, 'storage'), lab.guests(host, true)])
  const core = node.cpuinfo.cpus, ram = node.memory.total, reserve = 2 * 1024 ** 3
  check(isId(core) && isId(ram), 'No complete capacity figures from Proxmox.')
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
  const note = 'Storage shows physical free space. Only Deploy can verify volume commitments and reserves.'
  return { data: { ...data, note }, text: [
    name + ' · including stopped guests',
    table(['RESOURCE', 'TOTAL', 'ALLOCATED', 'RESERVED', 'REMAINING'], [
      ['vCPU', core, cpu, 0, core - cpu], ['RAM', gib(ram), gib(memory), gib(reserve), gib(ram - reserve - memory)]]),
    table(['STORE', 'TYPE', 'STATE', 'TOTAL', 'PHYSICAL FREE'], storage.map((s: Data) =>
      [s.name, s.type, s.active ? 'active' : 'inactive', gib(s.totalBytes), gib(s.physicalFreeBytes)])), note,
  ].join('\n\n') }
}

export async function devices(lab: Lab, name: string): Promise<Result> {
  const host: Host = await lab.host(name)
  const requests = [
    ['disks', 'disks/list', ['devpath', 'model', 'serial', 'size', 'type', 'health', 'used']],
    ['network', 'network', ['iface', 'type', 'active', 'bridge_ports', 'address', 'address6']],
    ['pci', 'hardware/pci?pci-class-blacklist=', ['id', 'vendor', 'device', 'subsystem_vendor', 'subsystem_device', 'device_name', 'iommugroup']],
    ['usb', 'hardware/usb', ['busnum', 'usbpath', 'vendid', 'prodid', 'manufacturer', 'product']],
  ] as const
  const results: Data = {}, unavailable: string[] = [], sections: string[] = []
  for (const [category, path, keys] of requests) {
    let rows
    try { rows = await lab.pve(host, path) }
    catch {
      unavailable.push(category)
      continue
    }
    check(Array.isArray(rows), 'Unexpected hardware inventory.')
    results[category] = rows.map(row => Object.fromEntries(keys.map(k => [k, row[k] ?? null])))
    sections.push(category.toUpperCase() + '\n' + table([...keys], rows.map(row =>
      keys.map(k => k === 'size' ? gib(row[k]) : row[k]))))
  }
  check(sections.length, 'No device inventory available. Check Proxmox reader access and connectivity.')
  if (unavailable.length) sections.push('Unavailable with current access or connectivity · ' + unavailable.join(', '))
  return { data: { host: name, ...results, unavailable }, text: sections.join('\n\n') }
}
