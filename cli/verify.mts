// This is deliberately outside the distributed command. Runs from trusted
// main after npm ci --ignore-scripts installs lockfile dependencies.
import { IO } from './src/io.mts'
import { verify, type ProofStatus } from './src/setup/proof.mts'

const io = new IO()
const status: ProofStatus = { stage: 'Start verification' }
try {
  await verify(io, process.env, status)
  console.log('The protected job read the expected credential versions and vaults.')
} catch (error) {
  process.exitCode = 1
  // This repository is public. Only emit known stage names and numeric status
  // here. Raw provider errors must stay off this job's stdout and stderr.
  console.error('Credential check failed at "' + status.stage + '".' + io.diagnostics.publicStatus)
  if (status.delivery && process.env.GITHUB_ACTIONS === 'true' && process.env.GITHUB_REF === 'refs/heads/main') {
    const env = { ...status.delivery, HOMELAB_REPORT_ERRORS: 'true' }
    const keep = ['PATH', 'GITHUB_ACTIONS', 'GITHUB_REF', 'GITHUB_SHA', 'GITHUB_RUN_ID', 'GITHUB_RUN_ATTEMPT', 'GITHUB_JOB']
    try {
      const receipt = await io.run('python3', ['-B', 'deploy/diagnostics.py', 'credentials'], {
        data: status.stage + '\n' + io.diagnostics.describe(error, true), isolated: true,
        env: { ...env, ...Object.fromEntries(keep.map(k => [k, process.env[k]!])) },
      })
      console.error(receipt)
    } catch {
      console.error('Could not save private verification details.' + io.diagnostics.publicStatus)
    }
  } else console.error('Check the environment and vault receipts with homelab credentials status.')
}
