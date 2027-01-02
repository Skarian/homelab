import { readFileSync } from 'node:fs'
import { read } from './run.ts'

export const passwordsItem = 'Server Root Passwords'

export function enterLabRepo(): void {
  process.chdir(read('git', 'rev-parse', '--show-toplevel'))
}

export function labDomain(): string {
  return readFileSync('domain', 'utf8').trim()
}

export function resourceName(domain: string, purpose: string): string {
  return `${domain.replaceAll('.', '-')}-${purpose}`
}
