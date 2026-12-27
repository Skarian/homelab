// This is deliberately outside the distributed command. Run the same
// verification code directly from trusted main without installing packages.
import { IO } from './src/io.mts'
import { verify } from './src/setup/proof.mts'

try {
  await verify(new IO(), process.env)
  console.log('The protected job read the expected credential versions and vaults.')
} catch {
  console.error('Check the environment, service account, vaults, item versions and access with homelab credentials status.')
  process.exitCode = 1
}
