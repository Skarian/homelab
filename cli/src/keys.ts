import { labDomain } from './lab.ts'
import { readWithEnv, runWithEnv } from './run.ts'

type Keys = Record<string, string>

export function secret(item: string, field: string): string {
  return `op://${labDomain()}/${item}/${field}`
}

export function runWithKeys(server: string, keys: Keys, ...command: string[]): void {
  runWithEnv(keys, 'op', ...connection(server), ...command)
}

export function readWithKeys(server: string, keys: Keys, ...command: string[]): string {
  return readWithEnv(keys, 'op', ...connection(server), ...command)
}

function connection(server: string): string[] {
  return ['run', '--', 'ssh', '-o', 'SendEnv=PROXMOX_PASSWORD BACKUP_*', `root@${server}`]
}
