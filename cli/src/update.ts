import { existsSync, readFileSync } from 'node:fs'
import { setTimeout } from 'node:timers/promises'
import { confirm } from '@clack/prompts'
import { backupOptions } from './backup.ts'
import { attempt, fail, read, run, runWithInput } from './run.ts'

interface Vm {
  name: string
  status: string
  pool?: string
  template?: number
}

const installScript = new URL('../update/install-updates.sh', import.meta.url)
const guide =
  'https://github.com/Skarian/homelab/blob/main/GUIDES.md#if-something-is-wrong-after-an-update'
const listVms = 'pvesh get /cluster/resources --type vm --output-format json'

export async function update(server: string, approved = false): Promise<void> {
  if (!existsSync(`servers/${server}/server.tf`)) fail(`There is no ${server} in servers/`)
  const vms: Vm[] = JSON.parse(read('ssh', ...connection(server), listVms))
  if (!approved && !(await approve(server, vms))) return

  if (vms.some((vm) => vm.pool === 'backup')) {
    run('ssh', ...connection(server), `vzdump --pool backup ${backupOptions}`)
  }
  await installUpdates(server)
  await restart(server)
  checkKernel(server)
  await checkVms(
    server,
    vms.filter((vm) => vm.status === 'running').map((vm) => vm.name),
  )
  run('ssh', ...connection(server), 'proxmox-boot-tool kernel unpin')
  console.log(`${server} is updated, and every VM that was on is on again.`)
}

async function approve(server: string, vms: Vm[]): Promise<boolean> {
  const withoutBackups = vms
    .filter((vm) => vm.pool !== 'backup' && vm.name !== 'backup' && !vm.template)
    .map((vm) => vm.name)
  if (withoutBackups.length > 0) {
    console.log(`These VMs don't have nightly backups, so they won't be backed up before the update:
${withoutBackups.join('\n')}\n`)
  }
  if (!process.stdin.isTTY) fail(`To update ${server}, run: homelab update ${server} --yes`)
  const answer = await confirm({
    message: `Update ${server} and restart it? Its VMs will be off during the restart.`,
    initialValue: false,
  })
  return answer === true
}

async function installUpdates(server: string): Promise<void> {
  const job = `homelab-update-${Date.now()}`
  const log = '/var/log/homelab-update.log'
  const start = `cat >/root/install-updates.sh && systemd-run --unit ${job} --remain-after-exit \
--property StandardOutput=truncate:${log} bash /root/install-updates.sh`
  runWithInput(readFileSync(installScript, 'utf8'), 'ssh', ...connection(server), start)

  const follow = `tail --follow --lines 20 --pid "$(systemctl show --property ExecMainPID --value ${job})" ${log}`
  const state = await waitFor(120, () => {
    attempt('ssh', [...connection(server), follow], { stdio: 'inherit' })
    const show = `systemctl show --property SubState --value ${job}`
    const { output } = attempt('ssh', [...connection(server), show])
    return ['', 'running'].includes(output.trim()) ? undefined : output.trim()
  })
  if (state !== 'exited') {
    fail(`The updates on ${server} didn't finish, so it wasn't restarted.
To continue, run: homelab update ${server}`)
  }
}

async function restart(server: string): Promise<void> {
  const readStart = 'cat /proc/sys/kernel/random/boot_id'
  const before = read('ssh', ...connection(server), readStart)
  attempt('ssh', [...connection(server), 'systemctl reboot'])
  console.log(`Waiting for ${server} to restart. This can take up to 15 minutes.`)
  const restarted = await waitFor(15, () => {
    const { status, output } = attempt('ssh', [...connection(server), readStart])
    return (status === 0 && output.trim() !== before) || undefined
  })
  if (!restarted) fail(`${server} didn't come back after the restart. What to do: ${guide}`)
}

function checkKernel(server: string): void {
  const usesNewest = '[ "$(ls -v /boot/vmlinuz-*-pve | tail -n 1)" = "/boot/vmlinuz-$(uname -r)" ]'
  if (attempt('ssh', [...connection(server), usesNewest]).status !== 0) {
    fail(`${server} didn't start with its new kernel. What to do: ${guide}`)
  }
}

async function checkVms(server: string, expected: string[]): Promise<void> {
  let missing = expected
  await waitFor(5, () => {
    const { status, output } = attempt('ssh', [...connection(server), listVms])
    if (status !== 0) return undefined
    const vms: Vm[] = JSON.parse(output)
    const running = vms.filter((vm) => vm.status === 'running').map((vm) => vm.name)
    missing = expected.filter((name) => !running.includes(name))
    return missing.length === 0 || undefined
  })
  if (missing.length > 0) {
    fail(`These VMs were on before the update and aren't now:
${missing.join('\n')}

What to do: ${guide}`)
  }
}

async function waitFor<Value>(
  minutes: number,
  check: () => Value | undefined,
): Promise<Value | undefined> {
  const end = Date.now() + minutes * 60_000
  while (Date.now() < end) {
    const value = check()
    if (value !== undefined) return value
    await setTimeout(5000)
  }
  return undefined
}

function connection(server: string): string[] {
  return ['-o', 'ConnectTimeout=5', '-o', 'ServerAliveInterval=5', `root@${server}`]
}
