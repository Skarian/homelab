export const launchCopy = {
  addSummary: 'Open a PR to add a new host (generation 1, no VMs)',
  addPlan: (repo: string, host: string) => [
    `Propose adding host ${host} (generation 1, no VMs) to ${repo}.`,
    '',
    '  - Open a public branch and pull request targeting main with changes only to hosts.json',
    '  - Leave your local files untouched',
    '  - Wait for your review before merging',
  ].join('\n'),
  addConfirm: 'Open this pull request on GitHub?',
  proposed: (url: string, repo: string, active = false) => active
    ? `Pull request opened at ${url}. Review and merge it on GitHub, wait for Deploy on main to finish, then run homelab enrollment status --repo ${repo} and homelab enrollment open --repo ${repo} when you are ready for that machine.`
    : `Pull request opened at ${url}. Review and merge it on GitHub, then run homelab preflight --repo ${repo}.`,
  existing: (host: string) => `Host ${host} is already declared in hosts.json.`,
  activateSummary: 'Deploy the live enrollment system after preflight rehearsal',
  activatePlan: (repo: string, domain: string, host: string, sha: string) => [
    `Deploy the enrollment service for ${domain} from ${repo} on main (${sha}).`,
    '',
    `  - Provision the emergency Login for ${host} in your recovery vault`,
    `  - Publish the Cloudflare Worker at enroll.${domain} through protected Deploy on main`,
    `  - Confirm ${host} is pending enrollment and the gate is closed`,
    '  - Once those checks pass, turn on future main deployments by setting LAB_ENABLED',
  ].join('\n'),
  activateConfirm: 'Publish the service and enable deployments once verified?',
  activated: (domain: string, host: string, repo: string) => [
    `Enrollment service ready at enroll.${domain} with ${host} pending and the gate closed.`,
    `Run homelab usb download. After checking the target machine, run homelab enrollment open --repo ${repo}. Confirm the exact disk at the installer before erasing anything.`,
  ].join('\n'),
  alreadyActive: (domain: string, open: boolean, hosts: { name: string, state: string }[], repo: string) => [
    `This lab is already active. Enrollment at enroll.${domain} is ${open ? 'open' : 'closed'}. Nothing was changed.`,
    '',
    ...hosts.map(h => `  ${h.name}  ${h.state}`),
    '',
    hosts.some(h => h.state === 'pending')
      ? `For a pending host, run homelab usb download, then homelab enrollment open --repo ${repo} when you are at the machine.`
      : `Run homelab status --repo ${repo} to check your hosts.`,
  ].join('\n'),
  beforeActivation: (repo: string) => `Run homelab activate --repo ${repo} to deploy enrollment for the first host on this commit.`,
}
