import { decode, IO, Stop, type Data, type Guidance } from './io.mts'

export const githubVersion = '2026-03-10'
export const githubApi = ['api', '--hostname', 'github.com', '-H', 'X-GitHub-Api-Version: ' + githubVersion]
export const retry = 'homelab doctor --providers'
export const sessionRetry = retry + ' --no-unlock'

export const manualSession = {
  message: 'No manual 1Password CLI session in this terminal. Desktop unlock is disabled for this command.',
  guidance: {
    resolution: 'Sign in manually in a private owner terminal. See docs/credentials.md. Never paste a session token into chat or a CLI argument.',
    effect: 'Stops without switching to the desktop app, signing you in or inspecting vaults.',
    retry: sessionRetry,
  },
}

function signInFailure(io: IO, message: string, guidance: Guidance) {
  return new Stop(message, 'provider', 1, io.noUnlock ? { ...guidance, retry: sessionRetry } : guidance)
}

const sessions: Record<string, Guidance> = {
  gh: { resolution: 'Check gh auth status. If signed out, propose gh auth login --hostname github.com.',
    effect: 'GitHub login can open a browser and save credentials on this computer.', retry },
  cf: { resolution: 'Propose cf auth login to the owner.',
    effect: 'Opens a browser for Cloudflare authorization and saves a local session.', retry },
  tailscale: { resolution: 'Ask the owner to confirm the lab tailnet before connecting in Tailscale.',
    effect: 'Connecting changes this device’s network access and may affect DNS.', retry },
  op: { resolution: 'Ask before retrying. Approve this terminal in 1Password if prompted. If no prompt appears, check the selected account and CLI integration.',
    effect: 'op user get --me checks the current profile only. It may ask you to unlock 1Password. It reads no vaults.', retry },
}

// Match only known failures. stderr may also contain an email, an account
// URL or a local path, so never use any part of it in the diagnostic.
export function opAccessError(stderr: string, code?: string, platform = process.platform,
  integration = process.env.OP_BIOMETRIC_UNLOCK_ENABLED) {
  const problem = (message: string, resolution: string) =>
    new Stop(message, 'provider', 1, { resolution, retry,
      effect: 'Ask before changing permissions or retrying. The provider check may prompt once and reads no vaults.' })
  if (code === 'ETIMEDOUT')
    return problem('The 1Password check timed out.', 'Check for a pending 1Password approval in the terminal app that ran setup.')
  if (/No accounts configured for use with 1Password CLI/i.test(stderr)) {
    const override = integration?.toLowerCase() === 'false'
    const mac = platform === 'darwin' ? ' On macOS 27, check System Settings > Privacy & Security > Files & Folders for the terminal or editor running setup. Look for “Data shared by 1Password” and restart that app after an approved change.' : ''
    return problem('1Password CLI cannot see an account from this terminal.',
      override ? 'OP_BIOMETRIC_UNLOCK_ENABLED=false disables desktop integration in this process. Check whether that is intentional before trying a terminal without this override.' :
        'Check the selected account and desktop CLI integration. An open desktop app alone cannot confirm terminal access.' + mac)
  }
  if (/LostConnectionToApp|connectionreset/i.test(stderr))
    return problem('1Password CLI lost its connection to the desktop app.',
      'Check that the desktop app stays open and unlocked with CLI integration enabled.')
}

function cloudflareSession(io: IO) {
  const uncertain = signInFailure(io, 'Could not verify Cloudflare sign-in.', {
    resolution: 'Check connectivity and confirm cf is the Cloudflare CLI before proposing a login.',
    effect: 'Checks the active Cloudflare session without opening a browser.', retry,
  })
  let status
  try { status = decode(io.run('cf', ['auth', 'whoami'], { timeout: 30 })) }
  catch { throw uncertain }
  if (status?.authenticated === false || status?.tokenValid === false)
    throw signInFailure(io, 'Cloudflare is signed out or the session has expired.', sessions.cf)
  if (status?.authenticated !== true || status.tokenValid !== true) throw uncertain
}

function account(io: IO, tool: string, args: string[], valid: (result: Data) => boolean): Data {
  try {
    const result = decode(io.run(tool, args, { timeout: 45, failure: tool === 'op' && !io.noUnlock ? opAccessError : undefined }))
    if (result && valid(result)) return result
  } catch (err) {
    if (err instanceof Stop && err.guidance && !(tool === 'op' && io.noUnlock)) throw err
  }
  if (tool === 'op' && io.noUnlock)
    throw new Stop('Cannot verify the manual 1Password CLI session. Check for expiry or a connection problem.', 'provider', 1, manualSession.guidance)
  throw signInFailure(io, 'Could not verify ' + tool + ' sign-in.', sessions[tool])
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
