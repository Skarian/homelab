export const standaloneCopy = {
  // Welcome and starting choice
  welcomeTitle: 'Homelab setup',
  welcomeIntro: 'Build and manage a Proxmox homelab with private dashboards, automated host installs and encrypted Google Drive VM backups. Setup asks separately before creating your repository, checking accounts, checking 1Password vaults and applying changes.',
  modePrompt: 'What would you like to do?',
  modeNewLabel: 'Set up a new homelab',
  modeNewHint: 'Create a new personal config repository on GitHub and walk through setup',
  modeExistingLabel: 'Connect an existing homelab',
  modeExistingHint: 'Verify a GitHub homelab repository you already own and link this computer',

  // GitHub sign-in, workflow scope and account check
  githubTitle: 'Check your GitHub account',
  githubIntro: 'Homelab stores your lab configuration in your own GitHub repository and runs deployments with GitHub Actions. Setup checks your GitHub sign-in and lists repositories you own.',
  githubConfirm: 'Check your GitHub account and repositories?',
  githubAccept: 'Yes, check GitHub',
  githubDecline: 'No, cancel',
  githubChecking: 'Checking your GitHub account...',
  githubChecked: (login: string) => `Signed in to GitHub as ${login}`,
  githubLoadingRepos: 'Loading your GitHub repositories...',
  githubLoadedRepos: (count: number) => count === 1 ? 'Found 1 GitHub repository' : `Found ${count} GitHub repositories`,
  githubSignInPrompt: 'GitHub CLI is signed out. Open GitHub sign-in in your browser now?',
  githubSignInAccept: 'Yes, open browser',
  githubSignInDecline: 'No, cancel',
  githubSigningIn: 'Waiting for GitHub sign-in in your browser...',
  githubSignedIn: (login: string) => `Signed in to GitHub as ${login}`,
  githubScopeTitle: 'Add GitHub workflow permission',
  githubScopePrompt: 'GitHub CLI needs the workflow permission to publish the starter workflow files to your new repository. Run gh auth refresh --hostname github.com --scopes workflow for your signed-in GitHub CLI now?',
  githubScopeAccept: 'Yes, add workflow permission',
  githubScopeDecline: 'No, cancel',
  githubScopeRefreshing: 'Waiting for GitHub workflow permission approval...',
  githubScopeRefreshed: 'GitHub CLI workflow permission added',
  githubScopeDeniedError: 'GitHub CLI still lacks workflow permission to publish starter workflows. Run gh auth refresh --hostname github.com --scopes workflow, then run homelab init again.',

  // Combined provider check for returning users (no repo name before GitHub verifies it)
  returningProvidersTitle: 'Check your GitHub, Cloudflare and Tailscale accounts',
  returningProvidersIntro: 'GitHub holds your lab repository and runs Actions, Cloudflare handles DNS plus storage for Terraform state and recovery data, and Tailscale connects your machines privately.',
  returningProvidersScope: [
    '  GitHub      Verify your linked repository, workflows, variables, environments and secret names',
    '  Cloudflare  Find active domains, token permissions and R2 storage for Terraform state and recovery data',
    '  Tailscale   Read your connected Tailscale network',
  ].join('\n'),
  returningProvidersConfirm: 'Check GitHub, Cloudflare and Tailscale?',

  // New lab config repository setup
  newRepoPrompt: (owner: string, suggested: string) => `Repository name under ${owner} (default ${suggested})`,
  newRepoTitle: (repo: string) => `Create public repository ${repo}`,
  newRepoPlan: (repo: string, source: string) => [
    `Create a public GitHub repository at ${repo} on main for your homelab configuration.`,
    '',
    `  - Adds starter config files, a README and 13 GitHub Actions workflows that run one specific version of ${source}`,
    '  - Enables GitHub Actions for this repository while keeping deployments off until you activate the lab',
    '  - Because this repository is public, anyone on GitHub can read future host names and VM configuration files you add later',
    '  - Passwords and keys stay in your 1Password vaults and GitHub environment secrets, outside this repository',
  ].join('\n'),
  newRepoConfirm: (repo: string) => `Create public GitHub repository ${repo}?`,
  newRepoAccept: 'Yes, create repository',
  newRepoDecline: 'No, cancel',
  newRepoPreview: (repo: string) => `Preview complete. To continue, run homelab init --new ${repo.split('/')[1]}.`,
  newRepoCreating: (repo: string) => `Creating public repository ${repo} on GitHub...`,
  newRepoWaiting: (repo: string) => `Waiting for GitHub to finish preparing ${repo}...`,
  newRepoCreated: (repo: string) => `Created public repository ${repo} on GitHub`,
  newRepoDelayedRetry: (repo: string) => {
    const name = repo.includes('/') ? repo.split('/')[1] : repo
    return `GitHub is still preparing ${repo}. Wait a moment, then run homelab init --new ${name} to check the saved repository and finish adding the starter files.`
  },
  newRepoConflict: (repo: string) => `${repo} already exists on your GitHub account. Choose a different name, or connect ${repo} as an existing homelab.`,
  resumeTitle: (repo: string) => `Finish setting up ${repo}`,
  resumeRepo: (repo: string) => {
    const name = repo.includes('/') ? repo.split('/')[1] : repo
    return `Setup already saved the GitHub repository ID for ${repo} before stopping. Continuing with homelab init --new ${name} checks that ${repo} still has only the original README or unmodified starter files, then finishes adding your starter files and 13 GitHub Actions workflows.`
  },
  resumeConfirm: (repo: string) => `Finish preparing the public repository ${repo}?`,
  resumeAccept: 'Yes, resume',
  newRepoCancelled: 'Cancelled before creating a GitHub repository. Nothing changed.',
  vaultInUse: (vault: string, repo: string) =>
    `Your 1Password vault ${vault} already belongs to the lab in ${repo}.`,
  moveChecking: (repo: string) => `Checking whether ${repo} has been used...`,
  moveRefused: (reason: string) => `Setup can only move a lab that was never deployed. This one can’t move because ${reason}`,
  moveTitle: 'Move your unfinished lab',
  movePlan: (from: string, repo: string, steps: string[]) => [
    `The unfinished lab in ${from} was never deployed, so ${repo} can take it over.`,
    '',
    '  - Keep your vault, Cloudflare tokens and buckets, Google Drive access and contact details',
    ...steps.map(step => '  - ' + step),
    `  - Leave the files, variables and secrets in ${from} as they are. Setup stops working from there`,
  ].join('\n'),
  moveConfirm: (from: string, repo: string) => `Move this lab from ${from} to ${repo}?`,
  moveCancelled: (from: string) => `Cancelled. The lab still belongs to ${from}.`,
  moveToken: (from: string | undefined, repo: string) => from
    ? `The new token for ${repo} works. Revoke only the older Homelab enrollment token, which was for ${from}.`
    : `The new token for ${repo} works. Revoke the older Homelab enrollment token.`,
  newRepoInterrupted: (repo: string) =>
    `Setup stopped while creating ${repo} before its GitHub ID could be saved. Check ${repo} on GitHub before trying again. If it exists with only the automatically created README, that name is taken, so pick a different name with homelab init --new NAME. If it already has Homelab workflows, run homelab connect ${repo}.`,
  interruptedAfterCreation: (repo: string) => `${repo} is ready on GitHub. Run homelab init --repo ${repo} to continue setup.`,
  interruptedAfterRemember: (repo: string) => `${repo} is saved on this computer. Run homelab init from any folder to finish setting up your providers and vaults.`,

  // Optional GitHub Actions activation on the repository
  enableActionsTitle: (repo: string) => `Enable GitHub Actions on ${repo}`,
  enableActionsPrompt: (repo: string) => `GitHub Actions is currently off on ${repo}. Enable GitHub Actions now so setup can verify credentials and run future workflows?`,
  enableActionsAccept: 'Yes, enable GitHub Actions',
  enableActionsDecline: 'No, cancel',
  enablingActions: (repo: string) => `Enabling GitHub Actions on ${repo}...`,
  enabledActions: (repo: string) => `GitHub Actions is enabled and verified on ${repo}`,

  // Existing lab connection and remembering the repository
  existingPickPrompt: 'Which GitHub repository holds your homelab?',
  existingNoRepos: 'No existing homelab repositories were found on your GitHub account. Enter a repository as owner/name, or run homelab init to create a new repository.',
  existingManualOption: 'Enter another repository (owner/name)',
  existingManualPrompt: 'GitHub repository (owner/name)',
  existingInspectTitle: (repo: string) => `Check ${repo} on GitHub`,
  existingInspectIntro: (repo: string) => `Verify you own ${repo} and read its workflows, variables, environments and secret names.`,
  existingChecking: (repo: string) => `Checking ${repo} on GitHub...`,
  existingVerified: (repo: string, domain?: string) => domain ? `Verified ${repo} for ${domain}` : `Verified ${repo} on GitHub`,
  rememberPrompt: (repo: string) => `Remember ${repo} as your default lab on this computer so homelab commands work from any folder?`,
  rememberAccept: 'Yes, remember on this computer',
  rememberDecline: 'No, use for this command only',
  remembered: (repo: string) => `Saved ${repo} as the default lab on this computer.`,
  connectedComplete: (repo: string, domain?: string, remembered = true) => [
    domain ? `Verified ${repo} (${domain}) on GitHub.` : `Verified ${repo} on GitHub.`,
    remembered
      ? 'This computer is linked to your repository. Run homelab init to check or finish setup, or homelab credentials status to inspect your lab.'
      : `Pass --repo ${repo} when running commands from other folders, or run homelab init --repo ${repo} to check or finish setup.`,
  ].join('\n'),
  connectedContinuePrompt: (repo: string) => `Continue checking Cloudflare, Tailscale and 1Password for ${repo} now?`,
  connectedContinueAccept: 'Yes, continue setup',
  connectedContinueDecline: 'No, stop here',
  connectedUnfinishedHint: (repo: string) => `Run homelab init from any folder whenever you are ready to continue setting up ${repo}.`,
  continueFromAnyFolder: (repo: string) => `${repo} is linked on this computer. Run homelab init from any folder to resume setup.`,

  // Cloudflare and Tailscale checks
  cloudTitle: 'Check Cloudflare and Tailscale',
  cloudIntro: 'Cloudflare handles your lab DNS plus storage for Terraform state and recovery data (VM backups go to Google Drive). Tailscale connects your machines and dashboards privately.',
  cloudScope: [
    '  Cloudflare  Find active domains, token permissions and R2 storage for Terraform state and recovery data',
    '  Tailscale   Read your connected Tailscale network',
  ].join('\n'),
  cloudConfirm: 'Check Cloudflare and Tailscale?',
  cloudAccept: 'Yes, check accounts',
  cloudDecline: 'No, cancel',
  cloudChecking: 'Checking Cloudflare and Tailscale...',
  cloudChecked: 'Checked Cloudflare and Tailscale',
  accountSummaryTitle: 'Connected accounts',
  accountSummary: (repo: string, domain: string, tailnet: string) => [
    `  GitHub      ${repo}`,
    `  Cloudflare  ${domain}`,
    `  Tailscale   ${tailnet}`,
  ].join('\n'),
  domainPrompt: 'Which Cloudflare domain should this lab use?',

  // 1Password vault checks and results
  vaultTitle: 'Check 1Password for existing Homelab credentials',
  vaultIntro: (labVault: string, recoveryVault?: string, stagingVault?: string) => {
    const recovery = recoveryVault ? `the ${recoveryVault} recovery vault` : 'the configured recovery vault'
    const lines = [
      '1Password stores your homelab credentials in dedicated vaults, including a separate recovery vault for emergency access such as recovery keys and host logins. 1Password may ask you to unlock.',
      '',
      '  - Check which 1Password vaults you can access',
      `  - If the ${labVault} vault exists, read its managed homelab credentials and test any saved Tailscale credentials`,
      `  - If ${recovery} exists, verify the vault itself. Setup opens only the public half of its LAN recovery key`,
    ]
    if (stagingVault) {
      lines.push(`  - If the ${stagingVault} vault exists, read its managed staging credentials`)
    }
    return lines.join('\n')
  },
  vaultConfirm: 'Check 1Password vaults and credentials?',
  vaultAccept: 'Yes, check 1Password',
  vaultDecline: 'No, cancel',
  vaultChecking: 'Checking 1Password vaults and credentials...',
  vaultChecked: 'Checked 1Password vaults',
  vaultFound: (name: string) => `${name} vault found`,
  vaultMissing: (name: string) => `${name} vault not found yet`,
  vaultRecoveryFound: (name?: string) => name ? `${name} recovery vault found` : 'Configured recovery vault found',
  vaultRecoveryMissing: (name?: string) => name ? `${name} recovery vault not found yet` : 'Configured recovery vault not found yet',

  // Setup plan headings and human-readable items
  planTitle: 'Setup plan',
  planRotateTitle: 'Credential rotation plan',
  planAutomatedHeading: 'What setup will do automatically',
  planManualHeading: 'What needs your input',
  planPermissionsHeading: 'Access you are granting',
  planAlreadyReady: 'Everything required for this lab is already in place.',
  planEnableWorkflows: (names: string[]) => `Turn on GitHub Actions workflows (${names.join(', ')}) so GitHub can verify credentials and run deployments`,
  planPinDomain: (domain: string) => `Save ${domain} as your lab domain on GitHub`,
  planCreateBuckets: (buckets: string[]) => `Create private Cloudflare R2 storage (${buckets.join(', ')}) for Terraform state and recovery data`,
  planCreateLabVault: (name: string) => `Create the ${name} 1Password vault for your lab credentials`,
  planUpdateLabVault: (name: string, items: string[]) => `Add missing credentials to the ${name} 1Password vault (${items.join(', ')})`,
  planCreateRecoveryVault: (name: string) => `Create the ${name} 1Password recovery vault for emergency host logins and a LAN recovery key that 1Password generates`,
  planCheckRecoveryKey: 'Check that 1Password keeps your LAN recovery key, and generate a new one if it doesn’t',
  planProtectEnvironment: (env: string) => `Protect the GitHub ${env} environment so only main can deploy`,
  planTailscaleTrust: (env: string) => `Connect GitHub ${env} to Tailscale so deployments can reach your hosts`,
  planTailscalePolicy: (sso: boolean, staging: boolean) => {
    const extras = [
      ...(sso ? ['MagicDNS and HTTPS sign-in'] : []),
      ...(staging ? ['staging access'] : []),
    ]
    const detail = extras.length ? ` plus ${extras.join(' and ')}` : ''
    return `Check your Tailscale network policy for host and root SSH access${detail}, then preview changes before saving`
  },
  planSaveGithubEnv: (env: string) => `Save your lab settings and 1Password access in GitHub ${env}, then run a verification check`,
  planUpgradeServiceAccount: (env: string, recoveryVault?: string) => {
    const recovery = recoveryVault ? `the ${recoveryVault} recovery vault` : 'the configured recovery vault'
    return `Create a new ${env} 1Password service account that covers ${recovery} too, then ask you to retire the old one`
  },
  planFinishServiceAccount: (env: string) => `Finish switching GitHub ${env} to its new 1Password service account`,
  planSaveBindings: (vaultName: string) => `Record your linked GitHub, Cloudflare and Tailscale accounts in the ${vaultName} vault`,
  planVerifyDrive: (label: string, askOnReject: boolean) => askOnReject
    ? `Verify your saved Google Drive account for ${label} and ask before reconnecting if Google rejects it`
    : `Verify your saved Google Drive account for ${label}`,
  planItemLabel: (item: string, staging = false) => {
    if (item === 'backup') {
      return staging ? 'staging backup password and Google Drive connection' : 'Google Drive disposable test connection'
    }
    const labels: Record<string, string> = {
      cloudflare: 'Cloudflare API and tunnel tokens',
      terraform: 'Cloudflare R2 Terraform state access',
      tailscale: 'Tailscale join credentials',
      dashboards: 'dashboard sign-in and HTTPS credentials',
      monitoring: 'monitoring password and alert email',
      installer: 'USB installer code',
      github: 'GitHub workflow dispatch token',
      'deploy-token': 'deployment password',
      recovery: 'SSH recovery public key',
      'vm-backup': 'Google Drive VM backup connection',
      tls: 'staging HTTPS certificate',
    }
    return labels[item] ?? item
  },

  // Doctor, help, switching computers, updates and actionable errors
  helpSummary: 'Set up a new homelab or resume setup for your linked repository',
  connectSummary: 'Link an existing GitHub homelab repository on this computer',
  repoFlagHelp: 'Target a GitHub repository (owner/name) for this command only, overriding your saved default and HOMELAB_REPO',
  updateCliOnlyHint: 'homelab update updates only the Homelab CLI. To update your lab workflows later, review a trusted release commit from Skarian/homelab main and update all caller files manually.',
  doctorNoRepo: 'No homelab repository is linked on this computer yet. Run homelab init for a new lab or homelab connect for an existing one.',
  doctorRepo: (repo: string) => `Linked homelab repository is ${repo}.`,
  anotherComputer: 'To use this lab from another computer, install the Homelab CLI and run homelab connect to verify and remember your GitHub repository.',
  switchRepoHint: 'To switch repositories on this computer, run homelab connect. For a single command, pass --repo owner/name or set HOMELAB_REPO.',
  missingRepoError: 'No homelab repository is linked on this computer. Run homelab init to start a new lab, homelab connect for an existing one, or pass --repo owner/name.',
  wrongOwnerError: (repo: string, login: string) => `GitHub CLI is signed in as ${login}, which lacks owner access to ${repo}. Sign in with the owning GitHub account or connect your own personal repository.`,
  wrongDefaultBranchError: (repo: string, branch: string) => `${repo} uses ${branch} as its default branch. Homelab requires main as the default branch.`,
  missingAdminError: (repo: string, login: string) => `GitHub account ${login} needs admin permission on ${repo} to manage environments and Actions settings.`,
  repoPermissionError: (repo: string, login: string) => `GitHub denied access while preparing ${repo} as ${login}. Confirm your account permissions and workflow scope, then try again.`,
  repoSetupFailedError: (repo: string) => `Could not finish setting up ${repo} on GitHub. Check whether the repository was created on GitHub before trying again.`,
  savedRepoMismatchError: (saved: string, actual: string) => `This computer remembers ${saved}, while GitHub resolved it to ${actual}. Run homelab connect to link the current repository.`,
  invalidProfileError: (path: string) => `Could not read your saved lab profile at ${path}. Run homelab connect to save your repository again, or pass --repo owner/name.`,
  saveProfileError: (path: string) => `Could not save your lab repository to ${path}. Check folder permissions or pass --repo owner/name on each command.`,
  revisionChangedError: (repo: string, source: string) => `The contents of ${repo} changed while setting it up for ${source}. Check ${repo} on GitHub before continuing.`,
  missingWorkflowsError: (repo: string, workflows: string[]) => `${repo} is missing required workflows on main (${workflows.join(', ')}). Check the starter caller workflows in your repository, then try again.`,
  actionsDisabledError: (repo: string) => `GitHub Actions is disabled on ${repo}. Enable Actions at https://github.com/${repo}/actions, then run homelab init again.`,
  actionsLocalOnlyError: (repo: string, link: string) => `GitHub only lets ${repo} run its own actions, so the Homelab workflows cannot start. Choose “Allow all actions and reusable workflows” at ${link}, then run homelab init again.`,
  actionsSelectedWarning: (source: string, link: string) => `This repository only runs selected actions. Allow GitHub’s own actions and ${source}/* at ${link}, plus any other action a failed run names.`,
  invalidRepoNameError: 'Use letters, numbers, hyphens, underscores or periods for the repository name.',
  invalidRepoFormatError: 'Use owner/name for the GitHub repository, for example maya/homelab-config.',
  repoNotFoundError: (repo: string) => `Could not find ${repo} on GitHub. Check the repository name and your GitHub sign-in, then try again.`,
  nonInteractiveRepoError: 'Pass --repo owner/name, set HOMELAB_REPO, or run homelab connect interactively before running this command non-interactively.',
}
