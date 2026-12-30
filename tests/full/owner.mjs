// Run one packaged CLI command in a real terminal and answer its prompts.
// node owner.mjs 'enrollment open' 'Prompt text' y 'Another prompt' '\r'
import { spawn } from 'node:child_process'
import { stripVTControlCharacters } from 'node:util'

const [command, ...rest] = process.argv.slice(2)
const child = spawn('script', ['-qefc', 'stty cols 180 rows 50; exec homelab ' + command, '/dev/null'], { stdio: ['pipe', 'pipe', 'inherit'] })
let pending = '', timer
const waiting = () => { clearTimeout(timer); timer = setTimeout(() => { console.error('\nStill waiting for: ' + rest[0]); child.kill() }, 1200_000) }
waiting()
child.stdout.setEncoding('utf8')
child.stdout.on('data', chunk => {
  process.stdout.write(chunk)
  pending += chunk
  if (!rest.length || !stripVTControlCharacters(pending).includes(rest[0])) return
  const [, answer] = rest.splice(0, 2)
  pending = ''
  waiting()
  // Let the prompt enter raw mode, and submit typed text as a separate key.
  const keys = answer.replaceAll('\\r', '\r')
  setTimeout(() => {
    if (keys.length === 1 || !keys.endsWith('\r')) return child.stdin.write(keys)
    child.stdin.write(keys.slice(0, -1))
    setTimeout(() => child.stdin.write('\r'), 50)
  }, 100)
})
child.on('close', code => {
  clearTimeout(timer)
  if (rest.length) console.error('Never asked: ' + rest[0])
  process.exitCode = code || (rest.length ? 1 : 0)
  child.stdin.destroy()
})
