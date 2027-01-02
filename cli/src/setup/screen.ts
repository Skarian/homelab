import { spawn } from 'node:child_process'
import { styleText } from 'node:util'
import { confirm, isCancel, log } from '@clack/prompts'

export function showStep(name: string, changes: string[], instructions: string[] = []): void {
  const list = changes.map((change) => styleText('dim', `• ${change}`))
  log.message([styleText('bold', name), ...list], { symbol: styleText('cyan', '●') })
  if (instructions.length > 0) log.message(instructions)
}

export async function askToContinue(question: string): Promise<void> {
  if (!answered(await confirm({ message: question }))) throw new Error('Setup stopped.')
}

export function answered<Answer>(answer: Answer): Exclude<Answer, symbol> {
  if (isCancel(answer)) throw new Error('Setup stopped.')
  return answer as Exclude<Answer, symbol>
}

export function openPage(url: string): void {
  const openers: Partial<Record<NodeJS.Platform, [string, ...string[]]>> = {
    darwin: ['open'],
    win32: ['rundll32', 'url.dll,FileProtocolHandler'],
  }
  const [command, ...args] = openers[process.platform] ?? ['xdg-open']
  log.message(styleText('dim', url))
  spawn(command, [...args, url], { stdio: 'ignore', detached: true })
    .on('error', () => log.warn('Open the link above in your browser.'))
    .unref()
}
