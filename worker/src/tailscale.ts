const api = 'https://api.tailscale.com/api/v2'

export async function createServerKey(clientId: string, clientSecret: string): Promise<string> {
  const { access_token } = await post<{ access_token: string }>('/oauth/token', {
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: clientId,
      client_secret: clientSecret,
    }),
  })
  const { key } = await post<{ key: string }>('/tailnet/-/keys', {
    headers: { Authorization: `Bearer ${access_token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      capabilities: {
        devices: {
          create: { reusable: false, ephemeral: false, preauthorized: true, tags: ['tag:server'] },
        },
      },
      expirySeconds: 24 * 60 * 60,
    }),
  })
  return key
}

async function post<Reply>(path: string, request: RequestInit): Promise<Reply> {
  const response = await fetch(api + path, { ...request, method: 'POST' })
  if (!response.ok) throw new Error(`${path} ${response.status} ${await response.text()}`)
  return response.json()
}
