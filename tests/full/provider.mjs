#!/usr/bin/env node
// Installed as op, cf, tailscale and wrangler. Ask the lab server in lab.mjs.
import { fstatSync } from 'node:fs'
import { request } from 'node:http'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { json, text } from 'node:stream/consumers'

const name = basename(process.argv[1])
const { OP_SERVICE_ACCOUNT_TOKEN, CLOUDFLARE_ACCOUNT_ID } = process.env
const args = process.argv.slice(2)
// The real op takes any pipe for a template, even an empty one.
if (name === 'op' && args[0] === 'item' && args[1] === 'create' && !args.includes('-') && fstatSync(0).isFIFO()) {
  process.stderr.write('[ERROR] 2026/12/30 00:00:00 invalid JSON in piped input\n')
  process.exit(1)
}
const reads = name === 'op' && args[0] === 'item' && (args.includes('-') || args[1] === 'edit')
const body = JSON.stringify({ name, args, data: reads ? await text(process.stdin) : undefined, env: { OP_SERVICE_ACCOUNT_TOKEN, CLOUDFLARE_ACCOUNT_ID } })
const socketPath = process.env.FULL_SOCKET ?? join(dirname(dirname(fileURLToPath(import.meta.url))), 'tools.sock')
const { code, out, err } = await new Promise((resolve, reject) => {
  request({ socketPath, method: 'POST' }, res => resolve(json(res))).on('error', reject).end(body)
})
if (out) process.stdout.write(out + '\n')
if (err) process.stderr.write(err + '\n')
process.exitCode = code
