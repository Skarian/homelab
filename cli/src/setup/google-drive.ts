import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { attempt, read } from '../run.ts'

export const downloads = join(homedir(), 'Downloads')
export const createAppPage =
  'https://console.cloud.google.com/auth/overview/personal?apis=ws&clientType=desktop'

export interface GoogleApp {
  file: string
  id: string
  secret: string
}

export async function waitForApp(since: number): Promise<GoogleApp> {
  for (;;) {
    const file = readdirSync(downloads)
      .filter((name) => /^client_secret_.*\.json$/.test(name))
      .map((name) => join(downloads, name))
      .find((path) => statSync(path).mtimeMs >= since)
    if (file) {
      const { installed } = JSON.parse(readFileSync(file, 'utf8'))
      if (!installed) throw new Error('This Google app is not a "Desktop app"')
      return { file, id: installed.client_id, secret: installed.client_secret }
    }
    await wait(1000)
  }
}

export function enableDrivePage(app: GoogleApp): string {
  const project = app.id.split('-')[0]
  return `https://console.cloud.google.com/apis/library/drive.googleapis.com?project=${project}`
}

export class DriveConnection {
  readonly #folder = mkdtempSync(join(tmpdir(), 'homelab-'))
  readonly #config = join(this.#folder, 'rclone.conf')

  signIn(app: GoogleApp): void {
    const access = ['client_id', app.id, 'client_secret', app.secret, 'scope', 'drive.file']
    read('rclone', 'config', 'create', 'drive', 'drive', ...access, '--config', this.#config)
  }

  isDriveEnabled(): boolean {
    const args = ['lsd', 'drive:', '--retries', '1', '--config', this.#config]
    const { status, errors } = attempt('rclone', args)
    if (status !== 0 && !/accessNotConfigured|SERVICE_DISABLED/.test(errors))
      throw new Error(errors)
    return status === 0
  }

  async waitUntilEnabled(): Promise<void> {
    while (!this.isDriveEnabled()) await wait(5000)
  }

  settings(): string {
    return readFileSync(this.#config, 'utf8')
  }

  forget(): void {
    rmSync(this.#folder, { recursive: true })
  }
}
