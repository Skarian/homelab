import { randomBytes } from 'node:crypto'
import { rmSync } from 'node:fs'
import { basename } from 'node:path'
import { cancel, confirm, intro, log, outro, password, select, spinner, text } from '@clack/prompts'
import {
  backupKeysItem,
  backupLoginsItem,
  backupTailscaleItem,
  passwordsItem,
  problemReportsItem,
  resourceName,
} from '../lab.ts'
import { attempt, read } from '../run.ts'
import * as cloudflare from './cloudflare.ts'
import * as github from './github.ts'
import * as google from './google-drive.ts'
import { Vault } from './onepassword.ts'
import { answered, askToContinue, openPage, showStep } from './screen.ts'
import { keysPage, Tailscale } from './tailscale.ts'

const addServerGuide = 'https://github.com/Skarian/homelab/blob/main/GUIDES.md#add-a-server'
const codeItem = 'USB Installer Enrollment'
const codeField = 'one-time password'

export async function setup(): Promise<void> {
  for (const tool of ['op', 'rclone', 'git']) attempt(tool, ['--version'])
  read('gh', 'auth', 'status')
  intro('homelab setup')
  try {
    const domain = await chooseDomain()
    const vault = await createVault(domain)
    await connectTailscale(domain, vault)
    await connectGoogleDrive(domain, vault)
    const repo = await createRepo(domain)
    await connectIssues(domain, vault, repo)
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    cancel(`${reason} Run "homelab setup" again to continue.`)
    process.exit(1)
  }
  outro(`To enroll your first server, follow ${addServerGuide}`)
}

async function chooseDomain(): Promise<cloudflare.Domain> {
  showStep(
    'Cloudflare',
    [
      'Choose the domain your homelab will use',
      'Set up a Cloudflare Worker to enroll new servers into your homelab',
      'Create an encrypted OpenTofu record of your infrastructure',
    ],
    ['Allow "API Token Provisioning" when Cloudflare asks for permissions.'],
  )
  await askToContinue('Sign in to Cloudflare?')
  cloudflare.signIn()
  const domains = cloudflare.listDomains()
  if (domains.length === 0) throw new Error('Your Cloudflare account has no domains. Add one.')
  const domain = answered(
    await select({
      message: 'Which domain should your homelab use?',
      options: domains.map((value) => ({ value, label: value.name })),
    }),
  )
  cloudflare.useAccountOf(domain)
  if (!cloudflare.canCreateTokens()) throw new Error('"API Token Provisioning" was not allowed.')
  return domain
}

async function createVault(domain: cloudflare.Domain): Promise<Vault> {
  showStep('1Password', [
    `Create the "${domain.name}" vault for your homelab's passwords and keys`,
    "Generate the code you'll enter in the USB installer to enroll new servers",
    'Generate the password that encrypts your OpenTofu record',
  ])
  await askToContinue('Create the vault?')
  const vault = new Vault(domain.name)
  if (!vault.has(codeItem)) {
    vault.save(codeItem, [{ label: codeField, type: 'OTP', value: newCode(domain.name) }])
  }
  for (const item of [passwordsItem, backupKeysItem, backupLoginsItem]) {
    if (!vault.has(item)) vault.save(item, [])
  }
  if (!vault.has('OpenTofu')) {
    const storage = cloudflare.createStorage(domain, resourceName(domain.name, 'opentofu'))
    const encryptionPassword = randomBytes(32).toString('base64url')
    vault.save('OpenTofu', [
      { label: 'storage address', type: 'STRING', value: storage.address },
      { label: 'access key id', type: 'STRING', value: storage.accessKeyId },
      { label: 'secret access key', type: 'CONCEALED', value: storage.secretAccessKey },
      { label: 'encryption password', type: 'CONCEALED', value: encryptionPassword },
    ])
  }
  return vault
}

function newCode(domain: string): string {
  const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
  const secret = [...randomBytes(32)].map((byte) => letters[byte % 32]).join('')
  return `otpauth://totp/${domain}?secret=${secret}&digits=8&period=30`
}

async function connectTailscale(domain: cloudflare.Domain, vault: Vault): Promise<void> {
  const changes = [
    'Let you connect to your servers as root',
    'Block servers and other tagged devices from connecting to your personal devices',
    'Let the Cloudflare Worker add new servers to your Tailscale network',
    'Let your servers send backups to the backup VM',
  ]
  if (vault.has('Tailscale') && vault.has(backupTailscaleItem)) {
    log.success('Tailscale is already connected')
  } else {
    showStep('Tailscale', changes, ['Click "Generate access token" and set it to expire in 1 day.'])
    await askToContinue('Open Tailscale?')
    openPage(keysPage)
    const token = answered(
      await password({
        message: 'Paste the token',
        validate: (value) =>
          value?.trim().startsWith('tskey-api-') ? undefined : 'It starts with tskey-api-',
      }),
    )
    await changeTailscale(new Tailscale(token.trim()), domain, vault)
  }
}

async function changeTailscale(
  tailscale: Tailscale,
  domain: cloudflare.Domain,
  vault: Vault,
): Promise<void> {
  const createLogin = async (item: string, purpose: string, tag: string, scopes: string[]) => {
    if (vault.has(item)) return
    const login = await tailscale.createLogin(resourceName(domain.name, purpose), tag, scopes)
    vault.save(item, [
      { label: 'client id', type: 'STRING', value: login.id },
      { label: 'client secret', type: 'CONCEALED', value: login.key },
    ])
  }
  let approved = false
  try {
    approved = answered(await confirm({ message: 'Apply these changes to Tailscale?' }))
    if (approved) {
      await tailscale.updateRules()
      await createLogin('Tailscale', 'enrollment', 'tag:server', ['auth_keys'])
      await createLogin(backupTailscaleItem, 'backup-vm', 'tag:backup', [
        'auth_keys',
        'devices:core',
      ])
    }
  } finally {
    await tailscale
      .deleteToken()
      .catch(() => log.warn(`Delete the token you pasted at ${keysPage}`))
  }
  if (!approved) throw new Error('Tailscale was not changed.')
}

async function connectGoogleDrive(domain: cloudflare.Domain, vault: Vault): Promise<void> {
  if (vault.has('Google Drive')) {
    log.success('Google Drive is already connected')
    return
  }
  showStep(
    'Google Drive',
    [
      'Create a Google app that can only access the files it creates',
      'Connect it to your Google Drive to store encrypted VM backups',
    ],
    [
      '1. Choose "Create a new project", then "Desktop app".',
      `2. Name the app "${resourceName(domain.name, 'backups')}".`,
      '3. Click "Continue", then "Download JSON".',
    ],
  )
  await askToContinue('Open Google to create the app?')
  const opened = Date.now()
  openPage(google.createAppPage)
  const app = await showProgress(
    `Waiting for the download in ${google.downloads}`,
    'Found the download',
    google.waitForApp(opened),
  )

  await askToContinue('Open Google again to let the app use your Drive?')
  const connection = new google.DriveConnection()
  try {
    connection.signIn(app)
    if (!connection.isDriveEnabled()) {
      log.message('Click "Enable" on the Google Drive API page.')
      await askToContinue('Open Google to turn on Drive for the app?')
      openPage(google.enableDrivePage(app))
      const enabled = connection.waitUntilEnabled()
      await showProgress('Waiting for Google to turn it on', 'Drive is on', enabled)
    }
    vault.save('Google Drive', [
      { label: 'rclone settings', type: 'CONCEALED', value: connection.settings() },
    ])
  } finally {
    connection.forget()
  }

  const message = `Delete ${basename(app.file)} from your Downloads? Its contents are now in 1Password.`
  if (answered(await confirm({ message }))) rmSync(app.file)
}

async function showProgress<Result>(
  message: string,
  finished: string,
  work: Promise<Result>,
): Promise<Result> {
  const progress = spinner()
  progress.start(message)
  try {
    const result = await work
    progress.stop(finished)
    return result
  } catch (error) {
    progress.error(message)
    throw error
  }
}

async function createRepo({ name: domain }: cloudflare.Domain): Promise<string> {
  let name = 'homelab-config'
  showStep('GitHub', [
    `Create a private "${name}" repo that defines your servers and VMs`,
    'Let the Cloudflare Worker open an issue there when something goes wrong',
  ])
  while (github.repoExists(name)) {
    if (github.isLabRepo(name, domain)) {
      log.success(`"${name}" is already set up`)
      return name
    }
    name = answered(
      await text({
        message: `You already have a "${name}" repo. What should the new one be called?`,
        validate: (value) => (/^[\w.-]+$/.test(value ?? '') ? undefined : 'Enter a name'),
      }),
    )
  }
  await askToContinue('Create the repo?')
  github.createLabRepo(name, domain)
  return name
}

async function connectIssues(domain: cloudflare.Domain, vault: Vault, name: string): Promise<void> {
  const repo = github.fullName(name)
  if (!vault.has(problemReportsItem)) {
    const token = await createIssuesToken(domain, name, repo)
    vault.save(problemReportsItem, [
      { label: 'server key', type: 'CONCEALED', value: randomBytes(32).toString('base64url') },
      { label: 'github token', type: 'CONCEALED', value: token },
    ])
  }
  await cloudflare.publishWorker(domain, resourceName(domain.name, 'enrollment'), {
    CODE_SECRET: new URL(vault.read(codeItem, codeField)).searchParams.get('secret') ?? '',
    TAILSCALE_CLIENT_ID: vault.read('Tailscale', 'client id'),
    TAILSCALE_CLIENT_SECRET: vault.read('Tailscale', 'client secret'),
    REPORT_KEY: vault.read(problemReportsItem, 'server key'),
    GITHUB_TOKEN: vault.read(problemReportsItem, 'github token'),
    LAB_REPO: repo,
  })
  log.success(`New servers can now enroll at enroll.${domain.name}`)
  log.success(`Problems will now open issues in "${name}"`)
}

async function createIssuesToken(
  domain: cloudflare.Domain,
  name: string,
  repo: string,
): Promise<string> {
  log.message([
    `1. Under "Repository access", choose "Only select repositories", then "${name}".`,
    '2. Click "Generate token" and copy it.',
  ])
  await askToContinue('Open GitHub to create the token?')
  openPage(github.newTokenPage(resourceName(domain.name, 'issues')))
  for (;;) {
    const answer = await password({
      message: 'Paste the token',
      validate: (value) =>
        value?.trim().startsWith('github_pat_') ? undefined : 'It starts with github_pat_',
    })
    const token = answered(answer).trim()
    if (await github.canReadIssues(token, repo)) return token
    log.warn(`This token can't read the issues in "${name}". Check which repo you chose for it.`)
  }
}
