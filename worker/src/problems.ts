import { DurableObject } from 'cloudflare:workers'

export interface ProblemsEnv {
  SILENCE: DurableObjectNamespace<Silence>
  REPORT_KEY: string
  GITHUB_TOKEN: string
  LAB_REPO: string
}

const silentAfter = 15 * 60 * 1000
const guide = 'https://github.com/Skarian/homelab/blob/main/GUIDES.md#check-open-issues'

export async function receiveReport(
  request: Request,
  env: ProblemsEnv,
  server: string,
): Promise<Response> {
  if (request.headers.get('Authorization') !== `Bearer ${env.REPORT_KEY}`) {
    return new Response('Wrong key', { status: 401 })
  }
  await env.SILENCE.getByName(server).restartTimer(server)
  const problems = (await request.text()).split('\n').filter(Boolean)
  if (problems.length > 0) await openIssues(env, server, problems)
  return new Response('Received')
}

export class Silence extends DurableObject<ProblemsEnv> {
  async restartTimer(server: string): Promise<void> {
    this.ctx.storage.kv.put('server', server)
    await this.ctx.storage.setAlarm(Date.now() + silentAfter)
  }

  override async alarm(): Promise<void> {
    const server = this.ctx.storage.kv.get<string>('server') ?? ''
    try {
      await openIssues(this.env, server, ['No contact for 15 minutes'])
    } catch (error) {
      console.error(error)
      await this.restartTimer(server)
    }
  }
}

async function openIssues(env: ProblemsEnv, server: string, problems: string[]): Promise<void> {
  const open = await github<{ title: string }[]>(env, 'GET', '?state=open&per_page=100')
  for (const problem of problems) {
    const title = `${server}: ${problem}`
    if (open.some((issue) => issue.title === title)) continue
    await github(env, 'POST', '', { title, body: `What to do: ${guide}` })
  }
}

async function github<Reply>(
  env: ProblemsEnv,
  method: string,
  query: string,
  body?: object,
): Promise<Reply> {
  const response = await fetch(`https://api.github.com/repos/${env.LAB_REPO}/issues${query}`, {
    method,
    headers: { Authorization: `Bearer ${env.GITHUB_TOKEN}`, 'User-Agent': 'homelab' },
    body: body ? JSON.stringify(body) : null,
  })
  if (!response.ok) throw new Error(`GitHub ${response.status} ${await response.text()}`)
  return response.json()
}
