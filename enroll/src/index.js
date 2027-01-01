import { DurableObject } from 'cloudflare:workers'
import { TOTP } from 'otpauth'
import firstBoot from './first-boot.sh'
import { alerts, checkDispatch, event, inventory, overdue, report, tick } from './health.js'
import { history, recordBackup, restore, retire, writer } from './history.js'
import { clean, diagnostics, failureResponse, InvalidBody, providerFailure, record as diagnose, rejected, requestObject, validAttempt } from './diagnostics.js'

const text = (body, status = 200) => new Response(body, { status })
const maxAttempts = 5
const locked = () => text('too many attempts; reopen enrollment', 429)
const bearer = request => request.headers.get('Authorization')?.match(/^Bearer (.+)$/)?.[1] ?? ''
const sha256 = async value => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)))]
  .map(byte => byte.toString(16).padStart(2, '0')).join('')
const secret = () => [...crypto.getRandomValues(new Uint8Array(32))].map(b => b.toString(16).padStart(2, '0')).join('')
const str = JSON.stringify
const phases = ['installer', 'prepare', 'register', 'download', 'install', 'network', 'connect', 'confirm']
const localOnly = key => key === 'monitor' || key === 'history' || key.startsWith('power:') || key.startsWith('diag:')

async function installerBody(request) {
  // A reboot can cut a progress report short. Discard it without throwing
  // inside the Durable Object's registration lock.
  const body = await request.json().catch(() => null)
  return body && typeof body === 'object' && !Array.isArray(body) ? body : null
}

export default {
  fetch: (request, env) => env.STORE.get(env.STORE.idFromName('enrollment')).fetch(request),
  scheduled: (_controller, env) => env.STORE.get(env.STORE.idFromName('enrollment')).checkHealth(),
}

export class Store extends DurableObject {
  kv = this.ctx.storage.kv
  memory = { sequence: 0, faults: new Map() }

  async fetch(request) {
    // Tie private errors and request logs to the CLI command that caused them.
    // Public installer routes cannot add arbitrary IDs to the private history.
    const command = request.headers.get('X-Homelab-Command')
    const installer = /^\/(?:ready|authorize|installer|answer|first-boot|enroll)(?:\/|$)/.test(new URL(request.url).pathname)
    const store = !installer && /^[0-9a-f]{12}$/.test(command ?? '')
      ? Object.create(this, { command: { value: command } }) : this
    return store.handle(request)
  }

  async handle(request) {
    const { pathname } = new URL(request.url)
    const [, route, arg] = pathname.split('/')
    const handler = {
      'POST ready': request => this.answer(request, 'ready'),
      'POST authorize': request => this.answer(request, 'authorize'),
      'POST answer': request => this.answer(request, 'answer'), 'POST installer': this.installer, 'GET first-boot': this.firstBoot,
      'POST enroll': this.enroll,
      'GET hosts': this.deployer(this.hosts), 'POST verified': this.deployer(this.verified),
      'POST power': this.deployer(this.reservePower),
      'GET status': this.status, 'POST progress': this.deployer(this.progress),
      'POST backup': this.backup,
      'GET history': history, 'POST request-restore': history,
      'POST restore': this.deployer(restore), 'POST writer': this.deployer(writer),
      'POST retire': this.deployer(retire),
      'GET alerts': alerts, 'PUT alerts': alerts, 'GET inventory': inventory,
      'GET diagnostics': this.deployer(diagnostics), 'POST diagnostics': this.deployer(diagnostics),
      'POST report': report, 'POST event': this.deployer(event),
      'GET export': this.deployer(this.export), 'POST import': this.deployer(this.import),
      'POST open': this.deployer(this.open), 'POST close': this.deployer(this.close),
    }[`${request.method} ${route}`]
    if (!handler) return text('not found', 404)
    let response
    try {
      response = await handler.call(this, request, arg)
    } catch (error) {
      // Never interpolate URL arguments (first-boot nonces), bodies or headers.
      if (error instanceof InvalidBody) return rejected(this, request.method + ' ' + route, error.message)
      const id = diagnose(this, request.method + ' ' + route, error, {}, [bearer(request), arg])
      return failureResponse(id, 500)
    }
    if (!['hosts', 'report'].includes(route) || !response.ok) console.log(request.method, route, response.status, ...(this.command ? ['command', this.command] : []))
    return response
  }

  async reporter(request, name, generation) {
    return this.env.DEPLOY_TOKEN && bearer(request) === await sha256(`${this.env.DEPLOY_TOKEN}:report:${name}:${generation}`)
  }

  async checkHealth() {
    if (this.sending) return
    this.sending = true
    try {
      await this.ctx.blockConcurrencyWhile(() => checkDispatch(this, Date.now()))
      await tick(this, Date.now(), message => this.env.MAIL.send(message))
    } catch (error) {
      const id = diagnose(this, 'Scheduled health check and alert delivery', error)
      throw new Error('Health check failed' + (id ? ' (reference ' + id + ')' : ''))
    } finally {
      this.sending = false
    }
  }

  checkCode(code) {
    const now = Date.now()
    const previous = this.kv.get('code')
    const attempts = previous?.attempts ?? 0
    const otp = new TOTP({ secret: this.env.INSTALL_TOTP })
    const delta = otp.validate({ token: code, timestamp: now, afterCounter: previous?.counter, window: 1 })
    if (delta === null) {
      this.kv.put('code', { counter: previous?.counter, attempts: attempts + 1 })
      return attempts + 1 >= maxAttempts ? locked() : text('invalid or used code', 401)
    }
    this.kv.put('code', { counter: otp.counter({ timestamp: now }) + delta })
  }

  target(network_interfaces) {
    const macs = [...new Set(network_interfaces.map(nic => String(nic.mac ?? '').toLowerCase()))]
      .filter(mac => /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/.test(mac) &&
        mac !== '00:00:00:00:00:00' && !(parseInt(mac, 16) & 1))
    if (!macs.length) return text('no usable network-card address', 422)
    const desired = JSON.parse(this.env.HOSTS ?? '{}')
    const records = new Map(this.kv.list({ prefix: 'host:' }))
    const overlaps = list => list?.some(mac => macs.includes(mac))
    if ([...records.values()].some(record => overlaps(record.retired_macs))) return text('retired network card', 403)
    const matches = [...records].filter(([, record]) => overlaps(record.macs))
    if (matches.length > 1) return text('network cards match multiple machines', 409)
    let name = matches[0]?.[0].slice(5)
    if (!name) {
      const pending = Object.keys(desired).filter(id => {
        const old = records.get(`host:${id}`)
        const { generation, replace_generation } = desired[id]
        return replace_generation == null ? !old
          : old?.generation === replace_generation && generation === replace_generation + 1
      })
      if (pending.length !== 1) {
        console.log(`refused new machine: ${pending.length} pending names`)
        return text('declare exactly one pending machine name', pending.length ? 409 : 403)
      }
      name = pending[0]
    }
    const host = desired[name]
    if (!host) return text('this machine is no longer declared in Git', 403)
    if (!Number.isSafeInteger(host.generation) || host.generation < 1) return text('declare a positive install generation', 422)
    const record = this.kv.get(`host:${name}`)
    const context = { host: name, generation: host.generation }
    if (record?.generation >= host.generation) {
      console.log(`refused ${name}: generation ${host.generation} already served`)
      this.fault('Start another install', 'This install generation was already used. If the install did not finish, raise the ' +
        'generation in hosts.json, deploy and run homelab enrollment open. If it finished, remove the USB.', context)
      return Object.assign(text('generation already served; declare a new generation in Git to reinstall', 409), { hint: 'generation used' })
    }
    if (!this.approved(name, host.generation)) {
      this.fault('Start an install', 'The hosts changed after enrollment was approved. Review them and run homelab enrollment open again.', context)
      return Object.assign(text('hosts changed since enrollment was approved; reopen enrollment', 409), { hint: 'approval changed' })
    }
    if (matches.length && host.replace_generation != null) return text('replacement requires new network cards', 403)
    return { name, host, macs, record, matches }
  }

  declared() {
    return Object.entries(JSON.parse(this.env.HOSTS ?? '{}')).map(([name, { generation }]) => {
      const record = this.kv.get('host:' + name)
      return { name, generation, recorded: record?.generation ?? null,
        state: record?.generation === generation ? record.state : 'pending' }
    })
  }

  // Additive detail for the owner. Never the error text or a credential.
  activity({ name, generation }) {
    const host = this.kv.get('host:' + name)
    if (host?.generation !== generation) return {}
    const { phase, last_seen, retry, deployment } = host
    const run = host.run ?? deployment?.run
    return { phase, last_seen, retry: retry && { phase: retry.phase, code: retry.code, count: retry.count, at: retry.at },
      run, attempt: deployment?.attempt, stage: deployment?.stage,
      dispatch: host.state === 'joined' && !run ? host.dispatch_failed ? 'refused' : 'unconfirmed' : undefined }
  }

  // The owner approves specific installs. A later deployment cannot reuse
  // that consent for another host or generation.
  approved(name, generation) {
    const approval = this.kv.get('approval')
    return !approval || approval.some(host => host.name === name && host.generation === generation)
  }

  // Public requests can repeat every few seconds. Accept fixed messages only
  // and reuse the reference, so callers cannot fill or evict the history.
  fault(action, problem, context = {}) {
    const { faults } = this.memory
    const key = [action, problem, context.host, context.generation].join('/')
    const last = faults.get(key)
    if (last && Date.now() - last.at < 300_000) return last.id
    const id = diagnose(this, action, problem, context)
    faults.set(key, { id, at: Date.now() })
    return id
  }

  installerFault(detail, message, context = {}) {
    const problem = detail instanceof SyntaxError ? 'Malformed ROOT_HASHES JSON' : detail
    return failureResponse(this.fault('Validate installer configuration', problem, context), 500, message)
  }

  // Console failures between the installer code and the erase confirmation.
  // Only the holder of the current grant can add one.
  async installer(request) {
    const token = await sha256(bearer(request))
    const body = await installerBody(request)
    const grant = this.kv.get('grant')
    if (grant?.hash !== token || !(grant.until > Date.now())) return text('invalid install grant', 401)
    if (typeof body?.detail !== 'string' || !body.detail.trim()) return text('invalid installer report', 400)
    diagnose(this, 'Installer console', body.detail.slice(0, 4096), { host: grant.name, generation: grant.generation }, [bearer(request)])
    return text('ok')
  }

  async answer(request, step) {
    const token = await sha256(bearer(request))
    const body = await installerBody(request)
    if (!body) return text('invalid installer request', 400)
    const { dmi, network_interfaces = [], install_disk } = body
    if (!Array.isArray(network_interfaces) || network_interfaces.some(nic => !nic || typeof nic !== 'object'))
      return text('invalid network interfaces', 400)
    const nonce = secret()
    const nonceHash = await sha256(nonce)
    if (!this.kv.get('open')) return text('enrollment closed until records are restored', 503)
    if (!/^[A-Z2-7]{32}$/i.test(this.env.INSTALL_TOTP))
      return this.installerFault('INSTALL_TOTP must contain 32 base32 characters', 'invalid installer configuration')
    const grant = this.kv.get('grant')
    if (step === 'answer' && (grant?.hash !== token || grant.until <= Date.now()))
      return text('invalid install grant', 401)
    const target = this.target(network_interfaces)
    if (target instanceof Response) {
      // A network card address proves little. Name the next step for the
      // console, never the host, its generation or the other machines.
      return step === 'answer' ? target : text(target.hint ?? 'no eligible install', 409)
    }
    if (step !== 'answer' && this.kv.get('code')?.attempts >= maxAttempts) return locked()
    const { name, host, macs, record, matches } = target
    let recovery
    const context = { host: name, generation: host.generation }
    try { recovery = JSON.parse(this.env.ROOT_HASHES)?.[name] }
    catch (error) { return this.installerFault(error, 'emergency login unavailable', context) }
    if (recovery?.generation !== host.generation ||
        !/^\$6\$[A-Za-z0-9./]{1,16}\$[A-Za-z0-9./]{86}$/.test(recovery.hash))
      return this.installerFault(!recovery ? 'Missing host in ROOT_HASHES'
        : recovery.generation !== host.generation ? 'Recovery login generation differs from host generation'
        : 'Invalid root password hash format', 'emergency login unavailable', context)
    const os_partition = matches.length ? record.os_partition ?? null : null
    const retry_disk = matches.length && record.state === 'answered' ? record.install_disk ?? 'unknown' : null
    if (step === 'ready') return text(os_partition || retry_disk ? 'reinstall' : 'ready')
    if (step === 'authorize') {
      const failure = this.checkCode(bearer(request))
      if (failure) return failure
      return this.ctx.blockConcurrencyWhile(async () => {
        this.kv.delete('grant')
        const failure = {}
        if (!await checkDispatch(this, Date.now(), true, failure))
          return failureResponse(failure.id, 424, 'dispatch unavailable')
        const preview = { name, generation: host.generation, os_partition, retry_disk }
        this.kv.put('grant', { ...preview, hash: nonceHash, macs, until: Date.now() + 10 * 60_000 })
        return Response.json({ ...preview, token: nonce }, { headers: { 'Cache-Control': 'no-store' } })
      })
    }
    if (typeof install_disk !== 'string' || !/^(?:unknown|[a-f0-9]{64})$/.test(install_disk))
      return text('confirm the disk with current installation media', 422)
    if (grant.name !== name || grant.generation !== host.generation || grant.os_partition !== os_partition ||
        grant.retry_disk !== retry_disk || (retry_disk && (retry_disk === 'unknown' || install_disk !== retry_disk)) ||
        grant.macs.length !== macs.length || !grant.macs.every(mac => macs.includes(mac))) return text('install target changed', 409)
    this.kv.delete('grant')
    const retired_macs = record?.retired_macs ?? []
    if (record && !matches.length) retired_macs.push(...record.macs)
    if (record?.nonce) this.kv.delete(`nonce:${record.nonce}`)
    this.kv.put(`host:${name}`, { name, macs, retired_macs, dmi, install_disk, dhcp: !host.network, generation: host.generation, state: 'answered',
      nonce: nonceHash, last_seen: new Date().toISOString() })
    this.kv.put(`nonce:${nonceHash}`, name)
    console.log(`answered ${name} generation ${host.generation}`)
    return text(this.render(name, host, nonce, recovery.hash))
  }

  render(name, host, nonce, rootHash) {
    const network = host.network
      ? `source = "from-answer"\ncidr = ${str(host.network.cidr)}\ngateway = ${str(host.network.gateway)}\n` +
        `dns = ${str(host.network.dns)}\nfilter.ID_NET_NAME_MAC = ${str(`*${host.network.mac.replaceAll(':', '').toLowerCase()}`)}`
      : 'source = "from-dhcp"'
    return `[global]
keyboard = "en-us"
country = "us"
fqdn = ${str(`${name}.${this.env.DOMAIN}`)}
mailto = ${str(`root@${this.env.DOMAIN}`)}
timezone = ${str(this.env.TIMEZONE)}
root-password-hashed = ${str('!' + rootHash)}
root-ssh-keys = [${str(this.env.RECOVERY_SSH_KEY)}]

[network]
${network}

[disk-setup]
filesystem = "ext4"
filter.DEVNAME = "__OS_DISK__"

[first-boot]
source = "from-url"
url = ${str(`${this.env.PUBLIC_URL}/first-boot/${nonce}`)}
ordering = "network-online"
`
  }

  async firstBoot(request, nonce) {
    const record = this.kv.get(`host:${this.kv.get(`nonce:${await sha256(nonce ?? '')}`)}`)
    if (!record) {
      this.fault('First boot download', 'Unknown or retired install link')
      return text('unknown or retired install', 404)
    }
    return text(firstBoot.replaceAll('__URL__', this.env.PUBLIC_URL)
      .replaceAll('__DHCP__', String(!!record.dhcp))
      .replaceAll('__NAME__', record.name).replaceAll('__NONCE__', nonce))
  }

  async enroll(request, step) {
    const body = await installerBody(request)
    const nonceHash = await sha256(bearer(request))
    if (step === 'retry' && typeof body?.detail === 'string')
      body.detail = clean(this, body.detail, [bearer(request)])
    return this.ctx.blockConcurrencyWhile(async () => {
      const name = this.kv.get('nonce:' + nonceHash)
      const action = 'First boot ' + (['keys', 'joined', 'retry', 'progress'].includes(step) ? step : 'request')
      const context = name && { host: name, generation: this.kv.get('host:' + name)?.generation }
      try {
        const response = body ? await this.register(nonceHash, step, body) : text('invalid enrollment report', 400)
        // curl -f deliberately withholds bodies on the host. Preserve our own
        // rejection at its source, once, and only for an authenticated install.
        if (!name && response.status === 401)
          this.fault(action, 'A machine used an unknown or retired enrollment credential')
        if (!context || response.ok || response.headers.has('X-Homelab-Error')) return response
        const reason = await response.text()
        const id = diagnose(this, action, reason, { ...context, status: response.status })
        return failureResponse(id, response.status, reason)
      }
      catch (error) {
        // An uncaught exception here resets the Durable Object and loses context.
        return failureResponse(error.reference ?? diagnose(this, action, error, context, [bearer(request)]))
      }
    })
  }

  async register(nonceHash, step, body) {
    const name = this.kv.get(`nonce:${nonceHash}`)
    const record = name && this.kv.get(`host:${name}`)
    if (!record) {
      // Verification retires the credential. If the host never got the reply
      // to its join, let the same device stop retrying. Nothing changes here.
      const settled = step === 'joined' && [...this.kv.list({ prefix: 'host:' })].some(([, host]) =>
        host.state === 'verified' && host.retired_nonce === nonceHash && host.node_id && host.node_id === body.node_id)
      return settled ? text('ok') : text('unknown or retired install', 401)
    }
    record.last_seen = new Date().toISOString()
    if (step === 'progress' || step === 'retry') {
      const { phase, code, detail } = body
      if (!phases.includes(phase)) return text('unknown phase', 400)
      record.phase = phase
      if (step === 'retry') {
        if (!Number.isInteger(code) || code < 1 || code > 255) return text('invalid exit code', 400)
        const last = record.retry
        const count = last?.phase === phase && last.code === code ? last.count + 1 : 1
        record.retry = { phase, code, count, at: record.last_seen }
        if (['download', 'install'].includes(phase) && typeof detail === 'string') record.retry.detail = clean(this, detail, [record.authkey]).slice(-4096)
        diagnose(this, phase === 'installer' ? 'Proxmox installer' : 'First boot ' + phase,
          typeof detail === 'string' && detail || 'See journalctl -u homelab-enroll.service',
          { host: name, generation: record.generation, code }, [record.authkey])
      }
      this.kv.put(`host:${name}`, record)
      console.log(name, step, phase, record.retry?.code, record.retry?.count)
      return text('ok')
    }
    if (step === 'keys') {
      if (record.node_id) return text('already joined Tailscale', 409)
      if (record.host_keys && record.host_keys !== body.host_keys) return text('host keys differ from the registered keys', 409)
      if (body.os_partition != null) {
        if (!/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(body.os_partition)) return text('invalid OS partition', 422)
        if (record.os_partition && record.os_partition !== body.os_partition) return text('OS partition changed', 409)
        record.os_partition = body.os_partition
        delete record.install_disk
      }
      Object.assign(record, { host_keys: body.host_keys, ca: body.ca, disks: body.disks, state: record.state === 'answered' ? 'registered' : record.state })
      this.kv.put(`host:${name}`, record)
      console.log(name, 'registered')
      if (!record.authkey || !(Date.parse(record.authkey_expires) > Date.now())) {
        const { key, expires } = await this.tailscaleKey({ host: name, generation: record.generation })
        if (!key || !(Date.parse(expires) > Date.now())) {
          const id = diagnose(this, 'Create Tailscale host key', !key ? 'Missing key' : 'Missing or invalid expiration',
            { host: name, generation: record.generation })
          return failureResponse(id, 502, 'invalid Tailscale key lifetime')
        }
        record.authkey = key
        record.authkey_expires = expires
      }
      delete record.retry
      this.kv.put(`host:${name}`, record)
      return text(record.authkey)
    }
    if (step === 'joined') {
      if (!record.host_keys) return text('register host keys first', 409)
      if (record.node_id && record.node_id !== body.node_id) return text('a different Tailscale device is recorded; reconcile it first', 409)
      if (record.state === 'joined') return this.requestDeploy(name)
      const device = await this.tailscaleDevice(body.node_id, record.name, record.generation)
      if (device.hostname !== record.name || !device.tags?.includes(this.env.TAILSCALE_TAG)) return text('device does not match this host', 409)
      const latest = this.kv.get(`host:${name}`)
      Object.assign(latest, { node_id: body.node_id, address: device.addresses[0], state: 'joined', last_seen: record.last_seen })
      latest.device_key_expiry = device.keyExpiryDisabled ? 'disabled' : device.expires ?? 'unknown'
      delete latest.phase
      delete latest.authkey
      delete latest.authkey_expires
      delete latest.retry
      this.kv.put(`host:${name}`, latest)
      console.log(name, 'joined')
      return this.requestDeploy(name)
    }
    return text('not found', 404)
  }

  // The host repeats its join until GitHub has a deployment for it. Record
  // each request first. After a lost reply, look for its run before asking again.
  async requestDeploy(name) {
    const key = 'host:' + name
    const { dispatch: last, ...host } = this.kv.get(key)
    const finish = run => {
      const { dispatch, dispatch_failed, phase, retry, ...rest } = this.kv.get(key)
      this.kv.put(key, { ...rest, ...(run && { run }) })
      return text('ok')
    }
    if (host.run || host.deployment?.run) return finish()
    const now = Date.now(), context = { host: name, generation: host.generation }
    const pending = id => failureResponse(id, 503, 'deployment not confirmed yet; the host will retry')
    if (last?.since) {
      let run
      try { run = await this.findDeploy(name, last.since) }
      catch (error) {
        return pending(error.reference ?? diagnose(this, 'Look for the requested deployment', error, context))
      }
      if (run) return finish(run)
    }
    if (now < last?.next) return pending(last.reference)
    const attempts = (last?.attempts ?? 0) + 1
    // GitHub can list an accepted run late. Allow it two minutes.
    const unknown = { attempts, since: last?.since ?? now, next: now + 120_000 }
    this.kv.put(key, { ...host, dispatch: unknown })
    const failure = {}
    let result
    try { result = await this.dispatchDeploy(`enrolled ${name}`, false, failure) }
    catch (error) {
      failure.unknown = true
      failure.id = diagnose(this, 'Dispatch deployment after enrollment', error, context)
    }
    if (result?.run) return finish(result.run)
    const refused = !!result?.dispatch_failed && !failure.unknown
    const { dispatch_failed, ...latest } = this.kv.get(key)
    this.kv.put(key, { ...latest, ...(refused && { dispatch_failed: true }), dispatch: {
      ...(refused ? { attempts, since: last?.since, next: now + Math.min(30_000 * 2 ** (attempts - 1), 900_000) } : unknown),
      reference: failure.id } })
    console.error(name, refused ? 'deployment dispatch refused' : 'deployment dispatch unconfirmed', failure.id)
    return pending(failure.id)
  }

  // Deploy puts the reason for these requests in its run title.
  async findDeploy(name, since) {
    const created = new Date(since - 2000).toISOString().slice(0, 19) + 'Z'
    const response = await fetch(`https://api.github.com/repos/${this.env.GITHUB_REPO}/actions/workflows/deploy.yml/runs` +
      '?event=workflow_dispatch&branch=main&per_page=100&created=' + encodeURIComponent('>=' + created), {
      redirect: 'manual', signal: AbortSignal.timeout(10_000),
      headers: { Authorization: `Bearer ${this.env.GITHUB_TOKEN}`, 'User-Agent': 'homelab-enroll', 'X-GitHub-Api-Version': '2026-03-10' },
    })
    if (!response.ok) throw Object.assign(new Error('GitHub refused the run list'), {
      reference: await providerFailure(this, 'Look for the requested deployment', response),
    })
    const ids = (await response.json()).workflow_runs
      .filter(run => run.display_title === 'Enrollment deployment enrolled ' + name)
      .map(run => run.id)
    return ids.length ? Math.min(...ids) : undefined
  }

  async tailscale(path, init, metadata) {
    const oauth = await fetch('https://api.tailscale.com/api/v2/oauth/token', {
      method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(10_000),
      body: new URLSearchParams({ grant_type: 'client_credentials',
        client_id: this.env.TAILSCALE_CLIENT_ID, client_secret: this.env.TAILSCALE_CLIENT_SECRET }),
    })
    if (!oauth.ok) throw Object.assign(new Error('Tailscale OAuth rejected'), {
      reference: await providerFailure(this, 'POST Tailscale OAuth token', oauth, [], metadata),
    })
    const { access_token } = await oauth.json()
    if (!access_token) throw new Error('Tailscale OAuth response is missing access_token')
    const response = await fetch(`https://api.tailscale.com/api/v2${path}`, {
      ...init, headers: { Authorization: `Bearer ${access_token}`, ...(init.body && { 'Content-Type': 'application/json' }) },
      redirect: 'manual', signal: AbortSignal.timeout(10_000),
    })
    if (!response.ok) throw Object.assign(new Error('Tailscale request rejected'), {
      reference: await providerFailure(this, init.method === 'POST' ? 'POST Tailscale host key' : 'GET Tailscale device',
        response, [access_token], metadata),
    })
    return response.json()
  }

  async tailscaleKey(metadata) {
    const expirySeconds = 90 * 24 * 3600
    if (this.env.FAKE_TAILSCALE) return { key: `tskey-test-${secret()}`, expires: new Date(Date.now() + expirySeconds * 1000).toISOString() }
    return this.tailscale('/tailnet/-/keys', {
      method: 'POST',
      body: JSON.stringify({
        capabilities: { devices: { create: { reusable: false, ephemeral: this.env.TAILSCALE_TAG === 'tag:homelab-test', preauthorized: true, tags: [this.env.TAILSCALE_TAG] } } },
        expirySeconds,
      }),
    }, metadata)
  }

  tailscaleDevice(id, name, generation) {
    if (this.env.FAKE_TAILSCALE) return { hostname: name, tags: [this.env.TAILSCALE_TAG], addresses: ['100.64.0.1'], keyExpiryDisabled: true }
    return this.tailscale(`/device/${encodeURIComponent(id)}`, {}, { host: name, generation })
  }

  dispatchIdentity() {
    return sha256(this.env.GITHUB_TOKEN ?? '')
  }

  async dispatchDeploy(reason, check = false, failure = {}) {
    if (this.env.FAKE_GITHUB === '1' && this.env.DOMAIN === 'lab.test' && !this.env.GITHUB_TOKEN)
      return { run: 1 }
    const action = check ? 'Check GitHub deployment dispatch' : 'Dispatch GitHub deployment'
    if (!this.env.GITHUB_TOKEN || !this.env.GITHUB_REPO) {
      failure.id = diagnose(this, action, 'Missing ' + (!this.env.GITHUB_TOKEN ? 'GITHUB_TOKEN' : 'GITHUB_REPO'))
      return { dispatch_failed: true }
    }
    const inputs = { reason, trial: this.env.TRIAL || '' }
    if (check) inputs.check_dispatch = 'true'
    const response = await fetch(`https://api.github.com/repos/${this.env.GITHUB_REPO}/actions/workflows/deploy.yml/dispatches`, {
      // This compatibility date supports manual redirects. Reject all 3xx
      // via response.ok below without forwarding the bearer token.
      method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(10_000),
      headers: { Authorization: `Bearer ${this.env.GITHUB_TOKEN}`, 'User-Agent': 'homelab-enroll',
        'Content-Type': 'application/json', 'X-GitHub-Api-Version': '2026-03-10' },
      body: JSON.stringify({ ref: 'main', inputs }),
    })
    if (!response.ok) {
      const id = await providerFailure(this, action, response)
      failure.id = id
      failure.unknown = response.status >= 500
      console.error('deploy dispatch', response.status, id)
      return { dispatch_failed: true }
    }
    const run = (await response.json()).workflow_run_id
    if (!Number.isSafeInteger(run) || run <= 0) throw new Error('missing workflow run')
    const header = response.headers.get('GitHub-Authentication-Token-Expiration')
    const expires = Date.parse(header)
    if (header && !Number.isFinite(expires))
      diagnose(this, action, 'Invalid GitHub-Authentication-Token-Expiration date', { run: String(run) })
    return check && Number.isFinite(expires) ? { run, expires } : { run }
  }

  deployer(handler) {
    return async (request, arg) => {
      if (!this.env.DEPLOY_TOKEN || bearer(request) !== this.env.DEPLOY_TOKEN) return text('bad deploy token', 401)
      return handler.call(this, request, arg)
    }
  }

  hosts() {
    const hosts = {}
    const desired = JSON.parse(this.env.HOSTS ?? '{}')
    for (const [key, { nonce, retired_nonce, authkey, ...record }] of this.kv.list({ prefix: 'host:' })) {
      const name = key.slice(5)
      if (record.backup?.kind === 'vm') {
        // This is derived at read time. An imported host record cannot
        // vouch for a writer that was never commissioned on this generation.
        record.backup = { ...record.backup, writerReady: record.state === 'verified' &&
          desired[name]?.generation === record.generation && this.kv.get('writer:' + name)?.generation === record.generation }
      }
      hosts[name] = record
    }
    return Response.json({ open: Boolean(this.kv.get('open')), worker_commit: this.env.WORKER_COMMIT, hosts })
  }

  async reservePower(request, name) {
    const { generation, issued } = await requestObject(request)
    // Synchronous reads and write in one Durable Object turn. Losing the
    // response consumes the confirmation but cannot repeat the power command.
    const host = this.kv.get('host:' + name)
    const key = 'power:' + name
    const age = Date.now() / 1000 - issued
    if (host?.state !== 'verified' || host.name !== name || host.generation !== generation ||
        JSON.parse(this.env.HOSTS ?? '{}')[name]?.generation !== generation)
      return rejected(this, 'Reserve power request', 'Host generation changed or is not verified', 409)
    if (!Number.isSafeInteger(issued) || age < 0 || age > 900)
      return rejected(this, 'Reserve power request', 'Confirmation is outside its 15-minute window', 409)
    if (issued <= (this.kv.get(key) ?? 0))
      return rejected(this, 'Reserve power request', 'Confirmation was already consumed or superseded', 409)
    this.kv.put(key, issued)
    return text('reserved')
  }

  async progress(request) {
    const { hosts, commit, run, stage, attempt } = await requestObject(request)
    if (!Array.isArray(hosts) || !hosts.every(name => typeof name === 'string'))
      return rejected(this, 'Update deployment progress', 'Expected an array of host names')
    if (!validAttempt(attempt)) return rejected(this, 'Update deployment progress', 'Expected a positive run attempt')
    for (const name of hosts) {
      const host = this.kv.get('host:' + name)
      if (host) this.kv.put('host:' + name, { ...host, deployment: { commit, run, ...(attempt && { attempt: String(attempt) }), stage, at: new Date().toISOString() } })
    }
    return text('ok')
  }

  async backup(request, name) {
    const body = await request.text()
    const initial = this.kv.get('host:' + name)
    const generation = initial?.generation
    const expected = generation && this.env.DEPLOY_TOKEN && await sha256(`${this.env.DEPLOY_TOKEN}:vm-backup:${name}:${generation}`)
    const host = this.kv.get('host:' + name)
    if (!expected || bearer(request) !== expected || host?.generation !== generation || host.backup?.kind !== 'vm')
      return text('unauthorized', 401)
    const result = recordBackup(this, name, generation, body, bearer(request))
    if (result.error) return rejected(this, 'Accept VM backup report', result.error, 400, { host: name, generation })
    const at = new Date().toISOString()
    host.backup = { kind: 'vm', at, since: host.backup.since ?? host.backup.at ?? at,
      lastSuccess: result === 'success' ? at : host.backup?.lastSuccess, failed: result !== 'success' }
    this.kv.put('host:' + name, host)
    return text('ok')
  }

  async status(request) {
    const password = await sha256(this.env.DEPLOY_TOKEN + ':status')
    if (!this.env.DEPLOY_TOKEN || request.headers.get('Authorization') !== 'Basic ' + btoa('lab:' + password))
      return new Response(null, { status: 401, headers: { 'WWW-Authenticate': 'Basic realm="Homelab"' } })
    if (request.headers.get('Accept') === 'application/json') {
      const declared = this.declared(), open = Boolean(this.kv.get('open'))
      const stale = open && declared.some(host => host.recorded !== host.generation && !this.approved(host.name, host.generation))
      return Response.json({ domain: this.env.DOMAIN, open,
        locked: this.kv.get('code')?.attempts >= maxAttempts,
        hosts: declared.map(host => ({ ...host, ...this.activity(host) })), ...(stale && { stale }) },
      { headers: { 'Cache-Control': 'no-store', Vary: 'Accept' } })
    }
    const escape = value => String(value ?? '—').replaceAll('&', '&amp;').replaceAll('<', '&lt;')
    const rows = Object.entries(JSON.parse(this.env.HOSTS ?? '{}')).map(([name, { alias, generation }]) => {
      const h = this.kv.get('host:' + name) ?? {}
      const d = h.deployment ?? {}
      const run = d.run || h.run
      const b = h.backup
      const stale = overdue(b, Date.now())
      const health = stale ? (b.failed ? 'Overdue (last attempt failed)' : 'Overdue')
        : b?.failed ? 'Failed' : b?.lastSuccess ? 'Succeeded' : 'Pending'
      const retry = h.retry && `${h.retry.phase} ×${h.retry.count} (exit ${h.retry.code})`
      return `<h2>${escape(alias ? `${alias} (${name})` : name)}</h2><p>${escape(h.generation === generation ? h.state : h.state ? `Waiting for USB, generation ${generation}` : 'Waiting for USB')} · Last contact ${escape(h.last_seen)}
        <p>Enrollment step ${escape(h.phase)} · Last retry ${escape(retry)}
        ${h.node_id ? `<p>Tailscale device key expiry at enrollment: ${escape(h.device_key_expiry)}` : ''}
        <p>Deployment ${escape(d.stage ?? (h.state === 'joined' && !run ? h.dispatch_failed ? 'GitHub refused the deployment. Retrying. Run homelab logs --lab for the reason.'
          : 'Dispatch unconfirmed. Checking GitHub before another request.' : undefined))} · ${escape(d.at)}
        ${b ? `<p>Backup ${health} · Last success ${escape(b.lastSuccess)}` : ''}
        <p>Requested ${escape(d.commit?.slice(0, 12))} · Last verified ${escape(h.verified_commit?.slice(0, 12))}
        ${run ? `· <a href="https://github.com/${this.env.GITHUB_REPO}/actions/runs/${Number(run)}">Actions log</a>` : ''}`
    })
    return new Response(`<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width">
      <title>Homelab</title><style>body{font:1rem/1.5 system-ui;margin:4vw}h2{border-top:1px solid #aaa;padding-top:1em}</style>
      <h1>Homelab</h1>${rows.join('') || 'No hosts declared'}`, {
      headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', Refresh: '15' },
    })
  }

  async verified(request, name) {
    const { commit, backups } = await requestObject(request)
    if (![undefined, false, 'vm'].includes(backups))
      return rejected(this, 'Verify deployment', 'Unsupported backup policy. Expected false or vm.')
    const record = this.kv.get(`host:${name}`)
    if (!['joined', 'verified'].includes(record?.state))
      return rejected(this, 'Verify deployment', 'Host has not joined', 409)
    if (record.nonce) {
      this.kv.delete(`nonce:${record.nonce}`)
      record.retired_nonce = record.nonce
    }
    for (const field of ['nonce', 'dispatch', 'dispatch_failed']) delete record[field]
    if (backups === 'vm') {
      if (record.backup?.kind !== 'vm') record.backup = { kind: 'vm', at: new Date().toISOString() }
    } else delete record.backup
    if (record.deployment?.commit === commit) Object.assign(record.deployment, { stage: 'Verified', at: new Date().toISOString() })
    this.kv.put(`host:${name}`, { ...record, state: 'verified', verified_commit: commit })
    return text('ok')
  }

  export() {
    const records = Object.fromEntries(this.kv.list())
    delete records.grant
    delete records.approval
    for (const key of Object.keys(records)) if (localOnly(key)) delete records[key]
    return Response.json(records)
  }

  async import(request) {
    const entries = Object.entries(await requestObject(request))
    this.ctx.storage.transactionSync(() => {
      const code = this.kv.get('code')
      for (const [key] of this.kv.list()) if (!localOnly(key)) this.kv.delete(key)
      for (const [key, value] of entries) if (!localOnly(key)) this.kv.put(key, value)
      this.kv.delete('grant')
      this.kv.delete('approval')
      if (code) this.kv.put('code', { ...code, counter: Math.max(code.counter ?? -1, this.kv.get('code')?.counter ?? -1) })
      this.kv.put('open', false)
    })
    return text('imported; enrollment closed')
  }

  async open(request) {
    const body = await request.text()
    if (body) {
      let approved
      try { approved = JSON.parse(body)?.approved } catch { return text('invalid enrollment approval', 400) }
      // Older clients send an empty object without naming the hosts.
      if (approved !== undefined) {
        const same = (a, b) => ['name', 'generation', 'recorded', 'state'].every(key => a?.[key] === b[key])
        const current = this.declared()
        if (!Array.isArray(approved) || approved.length !== current.length ||
            !current.every(host => approved.some(row => same(row, host))))
          return text('hosts changed since they were reviewed', 409)
        this.kv.put('approval', current.map(({ name, generation }) => ({ name, generation })))
      } else this.kv.delete('approval')
    } else this.kv.delete('approval')
    const code = this.kv.get('code')
    if (code?.attempts) this.kv.put('code', { counter: code.counter })
    this.kv.put('open', true)
    if (request.headers.get('Accept') === 'application/json')
      return Response.json({ open: true }, { headers: { 'Cache-Control': 'no-store' } })
    return text('enrollment open')
  }

  close() {
    // Do not disturb an answered install, code replay protection or registered hosts.
    this.kv.put('open', false)
    this.kv.delete('grant')
    this.kv.delete('approval')
    return Response.json({ open: false }, { headers: { 'Cache-Control': 'no-store' } })
  }
}
