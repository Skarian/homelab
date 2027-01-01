export const policyCopy = {
  keyTitle: 'Temporary Tailscale API key',
  keyInstructions: [
    'Setup uses this key to check your device, validate and apply the rules',
    'you approve, then set up device enrollment and GitHub trust.',
    'Paste it once below. It stays in memory for this run.',
  ].join('\n'),
  keyPrompt: 'Paste the temporary Tailscale API key',
  title: (tailnet: string) => `Tailscale policy changes for ${tailnet}`,
  intro: 'Setup adds only the missing rules below and keeps your existing rules and comments intact. Tailscale validates the full policy before anything is saved.',
  confirm: 'Apply these Tailscale changes?',
  accept: 'Yes, apply',
  decline: 'No, cancel',
  ready: 'Your Tailscale policy already has everything setup needs.',
  applied: 'Tailscale policy saved and verified.',
  validate: 'Validating Tailscale policy changes...',
  save: 'Saving Tailscale policy...',
  verify: 'Verifying Tailscale policy...',
  conflict: 'Someone edited your Tailscale policy while you were reviewing it, so nothing was overwritten. Run setup again to see a fresh preview.',
  external: 'Your Tailscale policy is managed outside Tailscale. Add the proposed rules to your policy source of truth, then run setup again.',
  missingVersion: 'Tailscale did not return a policy version, so setup cannot guard against simultaneous edits. Try again in a moment.',
  tester: 'Staging tester Tailscale login (press Enter to use your own login)',
  ownerAccess: (owner: string) => `Allow ${owner} root SSH and Proxmox UI access (TCP 22, 8006) to production hosts`,
  ciAccess: 'Allow GitHub Actions root SSH and Proxmox API access (TCP 22, 8006) to production and test hosts',
  dashboards: (owner: string) => `Allow ${owner} and GitHub Actions HTTPS access (TCP 443) to dashboards`,
  management: 'Allow the management server to reach Proxmox hosts on TCP 8006',
  backup: 'Allow Proxmox hosts to reach the backup server on TCP 443',
  sso: (owner: string) => `Allow ${owner} and dashboards to reach the identity provider on TCP 443`,
  staging: (tester: string) => `Allow ${tester} HTTPS access (TCP 443) to the staging service`,
  approveService: 'Allow tag:backup-staging to advertise the staging service automatically',
}

export const setupCopy = {
  github: 'Create a repository-scoped GitHub dispatch token from the prefilled form and paste it',
  tailscale: 'Create a 1-day Tailscale API key and review one policy plan',
  agreement: 'Review the Let’s Encrypt subscriber agreement',
  google: (purposes: string, count: number) => count === 1
    ? `Set up a Google Personal desktop app for ${purposes} (choose a new project, download the JSON and approve Drive once)`
    : `Set up ${count} Google Personal desktop apps for ${purposes} (choose a new project, download the JSON and approve Drive once per connection, same Google account works)`,
  revoke: 'Revoke your temporary Tailscale API key at https://login.tailscale.com/admin/settings/keys',
  oldAccount: 'Review any earlier 1Password service account and revoke it if nothing else uses it',
}

export const ownerCopy = {
  contacts: (login: string) => `Use ${login} for the lab owner and both contact email addresses?`,
  sameEmail: 'Yes, use this email',
  editEmails: 'Enter different addresses',
  dns: 'Enable MagicDNS across your tailnet so device names resolve automatically',
  https: 'Enable Tailscale HTTPS certificates for sign-in (issued device names appear in public certificate logs)',
  temporary: 'Create a fresh 1-day personal API key for setup only. On success, setup revokes it automatically only if Tailscale confirms a fresh, short-lived key ID and type. Otherwise you will need to revoke it yourself.',
  removeKey: 'Revoking temporary Tailscale API key...',
  revoked: 'Temporary Tailscale API key revoked.',
  defaultRule: 'Your Tailscale policy still has the broad default allow rule, so personal and lab devices can reach each other both ways. Setup leaves it in place because it cannot safely decide which other traffic you want to remove.',
  cloudflare: 'When Cloudflare asks for permissions, make sure API Token Provisioning is checked before approving.',
  githubLogin: (repo: string) => `Sign in as the owner of ${repo}. GitHub CLI saves the session on this computer and may ask which Git protocol to use. Setup checks the owner again before reading 1Password.`,
  github: (repo: string) => `The form prefills the token name and Actions permissions. Choose only ${repo} under Repository access, keep No expiration, generate the token and paste it below.`,
  googleWait: 'Setup watches your Downloads folder for the new Google desktop app JSON, then opens Google sign-in.',
  userSteps: 'Steps that need your input',
}
