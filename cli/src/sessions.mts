import { decode, IO, Stop, type Data, type Guidance } from './io.mts'
import { ownerCopy } from './setup/setup-copy.mts'

export const githubVersion = '2026-03-10'
export const githubApi = ['api', '--hostname', 'github.com', '-H', 'X-GitHub-Api-Version: ' + githubVersion]
export const retry = 'homelab doctor --providers'

const sessions: Record<string, Guidance> = {
  gh: {
    resolution: 'Run gh auth status. If signed out, run gh auth login --hostname github.com.',
    effect: 'Opens your browser to sign in and saves the GitHub login on this computer.',
    retry,
  },
  cf: {
    resolution: 'Run cf auth login. ' + ownerCopy.cloudflare,
    effect: 'Opens your browser and saves a local Cloudflare session.',
    retry,
  },
  tailscale: {
    resolution: 'Open Tailscale and connect to your lab tailnet.',
    effect: 'Switching networks changes which devices and DNS servers this computer can reach.',
    retry,
  },
  op: {
    resolution: 'Check the selected account and CLI integration in the 1Password app, and approve this terminal if prompted.',
    effect: 'Reads your 1Password profile only. 1Password may ask to unlock.',
    retry,
  },
}

// Match known failures for guidance. IO attaches the redacted error separately.
export function opAccessError(stderr: string, code?: string, platform = process.platform,
  integration = process.env.OP_BIOMETRIC_UNLOCK_ENABLED) {
  const problem = (message: string, resolution: string) =>
    new Stop(message, 'provider', 1, {
      resolution, retry,
      effect: 'Retrying checks your 1Password profile only and may ask to unlock.',
    })
  if (code === 'ETIMEDOUT')
    return problem('The 1Password check timed out.', 'Check for a pending 1Password approval prompt in this terminal or desktop app.')
  if (/No accounts configured for use with 1Password CLI/i.test(stderr)) {
    const override = integration?.toLowerCase() === 'false'
    const mac = platform === 'darwin'
      ? ' On macOS 27, open System Settings > Privacy & Security > Files & Folders, enable "Data shared by 1Password" for your terminal or editor, then restart that app.'
      : ''
    return problem('1Password CLI cannot see an account from this terminal.',
      override
        ? 'OP_BIOMETRIC_UNLOCK_ENABLED=false disables desktop integration in this terminal. Remove that setting or try another terminal.'
        : 'Open the 1Password app, check the selected account and enable CLI integration.' + mac)
  }
  if (/LostConnectionToApp|connectionreset/i.test(stderr))
    return problem('1Password CLI lost its connection to the desktop app.',
      'Keep the 1Password desktop app open and unlocked with CLI integration enabled.')
}

export class CloudflareLogin extends Stop {}
export class GitHubLogin extends Stop {}

function githubAccessError(stderr: string) {
  if (/To get started with GitHub CLI, please run:\s*gh auth login|Bad credentials \(HTTP 401\)/i.test(stderr))
    return new GitHubLogin('GitHub CLI needs a fresh sign-in.', 'provider', 1, sessions.gh)
}

async function cloudflareSession(io: IO) {
  const uncertain = new Stop('Could not verify Cloudflare sign-in.', 'provider', 1, {
    resolution: 'Check network connectivity and confirm cf is the Cloudflare CLI.',
    effect: 'Checks your existing Cloudflare session without opening a browser.',
    retry,
  })
  let status
  try { status = decode(await io.run('cf', ['auth', 'whoami'], { timeout: 30 })) }
  catch (error) { io.diagnostics.capture('Read the Cloudflare sign-in', error); throw uncertain }
  if (status?.authenticated === false || status?.tokenValid === false)
    throw new CloudflareLogin('Cloudflare is signed out or the session expired.', 'provider', 1, sessions.cf)
  if (status?.authenticated !== true || status.tokenValid !== true) {
    uncertain.message += ' The response did not confirm ' +
      ['authenticated', 'tokenValid'].filter(k => status?.[k] !== true).join(' or ') + '.'
    throw uncertain
  }
}

async function account(io: IO, tool: string, args: string[], valid: (result: Data) => boolean): Promise<Data> {
  try {
    const failure = tool === 'op' ? opAccessError : tool === 'gh' ? githubAccessError : undefined
    const result = decode(await io.run(tool, args, { timeout: 45, failure }))
    if (result && valid(result)) return result
  } catch (err) {
    io.diagnostics.capture('Check ' + tool + ' sign-in', err)
    if (err instanceof Stop && err.guidance) throw err
  }
  const service = tool === 'op' ? '1Password' : tool === 'gh' ? 'GitHub' : 'Tailscale'
  throw new Stop('Could not verify your ' + service + ' sign-in.', 'provider', 1, sessions[tool])
}

// These perform just the read needed by the wizard. Doctor discards account
// details immediately and reports only success or a controlled diagnostic.
export const signIns = {
  gh: (io: IO) => account(io, 'gh', [...githubApi, '--method', 'GET', '/user'], data => !!data.login),
  cf: cloudflareSession,
  tailscale: (io: IO) => account(io, 'tailscale', ['status', '--json', '--peers=false'],
    data => data.BackendState === 'Running' && data.CurrentTailnet && data.Self?.ID),
  // whoami can report no session before the desktop app authorizes the first read.
  // Request the current user once, so declining a prompt never triggers a fallback.
  op: (io: IO) => account(io, 'op', ['user', 'get', '--me', '--format=json'], data =>
    typeof data.id === 'string' && data.id.trim().length > 0 &&
    typeof data.email === 'string' && data.email.includes('@')),
}
