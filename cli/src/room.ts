import { CommandFailed, read } from './run.ts'

const coresPerThread = 2
const memoryForProxmox = 2
const gibibyte = 1024 ** 3

interface Vm {
  cpu?: { cores: number; sockets: number }[]
  memory?: { dedicated: number }[]
  disk?: { datastore_id: string; size: number }[]
}

interface Plan {
  planned_values: { root_module: { resources?: { type: string; values: Vm }[] } }
}

export function checkRoom(server: string, planJson: string): void {
  const plan: Plan = JSON.parse(planJson)
  const vms = (plan.planned_values.root_module.resources ?? [])
    .filter((resource) => resource.type === 'proxmox_virtual_environment_vm')
    .map((resource) => resource.values)
  const { threads, memory, storage } = serverSize(server)
  const needed = {
    cores: total(vms, (vm) => (vm.cpu?.[0]?.cores ?? 1) * (vm.cpu?.[0]?.sockets ?? 1)),
    memory: total(vms, (vm) => (vm.memory?.[0]?.dedicated ?? 512) / 1024),
    storage: total(vms, vmStorage),
  }

  const problems: string[] = []
  if (needed.memory > memory) {
    problems.push(shortage(server, 'memory', gb(needed.memory), 'Available', gb(memory)))
  }
  if (needed.storage > storage) {
    problems.push(shortage(server, 'disk space', gb(needed.storage), 'Available', gb(storage)))
  }
  if (needed.cores > threads * coresPerThread) {
    const limit = `${threads * coresPerThread} cores (${coresPerThread} for each of its ${threads} threads)`
    problems.push(shortage(server, 'CPU', `${needed.cores} cores`, 'Limit', limit))
  }
  if (problems.length === 0) return
  console.error(`\n${problems.join('\n\n')}\n\nNo VMs on ${server} were changed.`)
  throw new CommandFailed('homelab deploy', 1)
}

function serverSize(server: string): { threads: number; memory: number; storage: number } {
  const [threads, memory, storage] = read(
    'ssh',
    `root@${server}`,
    "nproc; awk '/MemTotal/ {print $2}' /proc/meminfo; lvs --noheadings --nosuffix --units b --options lv_size pve/data",
  )
    .split('\n')
    .map(Number)
  if (!threads || !memory || !storage) throw new Error(`Could not read the size of ${server}.`)
  return {
    threads,
    memory: memory / 1024 ** 2 - memoryForProxmox,
    storage: storage / gibibyte,
  }
}

function vmStorage(vm: Vm): number {
  return total(vm.disk ?? [], (disk) => (disk.datastore_id === 'local-lvm' ? disk.size : 0))
}

function total<Item>(items: Item[], amount: (item: Item) => number): number {
  return items.reduce((sum, item) => sum + amount(item), 0)
}

function gb(amount: number): string {
  return `${Number(amount.toFixed(1))} GB`
}

function shortage(
  server: string,
  kind: string,
  needed: string,
  limitName: string,
  limit: string,
): string {
  return `${server} does not have enough ${kind}.

  ${'Your VMs need'.padEnd(16)}${needed}
  ${limitName.padEnd(16)}${limit}`
}
