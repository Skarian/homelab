import { isCurrentCode } from './code.ts'
import { createServerKey } from './tailscale.ts'

interface Env {
  TRIES: RateLimit
  CODE_SECRET: string
  TAILSCALE_CLIENT_ID: string
  TAILSCALE_CLIENT_SECRET: string
}

export default {
  async fetch(request, env) {
    if (request.method !== 'POST') return new Response('Not found', { status: 404 })

    const { success: allowed } = await env.TRIES.limit({ key: 'code' })
    if (!allowed) return new Response('Too many tries. Wait a minute.', { status: 429 })

    const code = await request.text()
    if (!isCurrentCode(code, env.CODE_SECRET)) return new Response('Wrong code', { status: 401 })

    try {
      return new Response(
        await createServerKey(env.TAILSCALE_CLIENT_ID, env.TAILSCALE_CLIENT_SECRET),
      )
    } catch (error) {
      console.error(error)
      return new Response('Tailscale did not create a key', { status: 502 })
    }
  },
} satisfies ExportedHandler<Env>
