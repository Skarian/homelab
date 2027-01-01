import { clack, pc } from './vendor/ui.mts'
import { safe, type AskOptions, type Choice, type ProgressHandle, type SpinnerHandle, type UIAdapter } from './io.mts'

function colors(stream: { isTTY?: boolean } = process.stderr) {
  const noColor = process.env.NO_COLOR !== undefined && process.env.NO_COLOR !== ''
  const enabled = Boolean(stream.isTTY && !noColor && process.env.TERM !== 'dumb')
  return pc.createColors(enabled)
}

export function createUI(): UIAdapter {
  const streams = () => ({ input: process.stdin, output: process.stderr })
  return {
    intro(title) {
      const c = colors()
      clack.intro(c.bold(c.cyan(title)), { output: process.stderr })
    },
    outro(message) {
      const c = colors()
      clack.outro(c.green(message), { output: process.stderr })
    },
    note(body, title) {
      clack.note(body, title, { output: process.stderr })
    },
    step(message) {
      clack.log.step(message, { output: process.stderr })
    },
    info(message) {
      clack.log.info(message, { output: process.stderr })
    },
    success(message) {
      clack.log.success(message, { output: process.stderr })
    },
    warn(message) {
      clack.log.warn(message, { output: process.stderr })
    },
    error(message) {
      clack.log.error(message, { output: process.stderr })
    },
    text(message, opts?: AskOptions) {
      return clack.text({
        message,
        placeholder: opts?.placeholder,
        defaultValue: opts?.defaultValue,
        // Clack applies the default after validation. Check the same value Enter will submit.
        validate: opts?.validate ? value => opts.validate!(value || opts.defaultValue || '') : undefined,
        ...streams(),
      })
    },
    password(message, opts?: AskOptions) {
      return clack.password({
        message,
        validate: opts?.validate ? value => opts.validate!(value ?? '') : undefined,
        clearOnError: true,
        ...streams(),
      })
    },
    confirm(message, opts) {
      return clack.confirm({
        message,
        initialValue: false,
        active: opts?.active ?? 'Yes',
        inactive: opts?.inactive ?? 'No',
        ...streams(),
      })
    },
    select<T extends string>(message: string, options: Choice<T>[], initialValue?: T) {
      return clack.select({
        message,
        options: options.map(o => ({ value: o.value, label: o.label, ...(o.hint && { hint: o.hint }) })) as any,
        initialValue,
        ...streams(),
      }) as Promise<T | symbol>
    },
    isCancel(value) {
      return clack.isCancel(value)
    },
    spinner(message, timer = false): SpinnerHandle {
      const s = clack.spinner({ output: process.stderr, indicator: timer ? 'timer' : 'dots' })
      s.start(message)
      return {
        update(next) { s.message(next) },
        done(next) { s.stop(next) },
        fail(next) { s.error(next) },
        clear() { s.clear() },
      }
    },
    progress(max, message): ProgressHandle {
      const p = clack.progress({ output: process.stderr, max, style: 'block', size: 28 })
      p.start(message)
      return {
        advance(step, next) { p.advance(step, next) },
        done(next) { p.stop(next) },
        fail(next) { p.error(next) },
      }
    },
  }
}

export function formatError(message: string, detail?: string): string {
  const c = colors(process.stderr)
  const head = c.red('✗') + ' ' + c.bold(safe(message))
  return detail ? head + '\n' + safe(detail) : head
}
