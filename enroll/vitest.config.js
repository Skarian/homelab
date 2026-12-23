import { cloudflareTest } from '@cloudflare/vitest-plugin'
import { defineConfig } from 'vitest/config'
import hosts from './test/hosts.json' with { type: 'json' }

export default defineConfig({
  plugins: [cloudflareTest({
    wrangler: { configPath: './wrangler.jsonc' },
    miniflare: {
      bindings: {
        HOSTS: JSON.stringify(hosts),
        DOMAIN: 'lab.test',
        WORKER_COMMIT: 'test-revision',
        GITHUB_REPO: 'example/homelab',
        DEPLOY_TOKEN: 'deploy-test-token',
        RECOVERY_SSH_KEY: 'ssh-ed25519 AAAATEST recovery',
        PUBLIC_URL: 'http://10.0.2.2:8787',
        FAKE_TAILSCALE: '1',
      },
    },
  })],
})
