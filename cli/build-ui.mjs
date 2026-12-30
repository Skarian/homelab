import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { build } from 'esbuild'

const result = await build({
  entryPoints: ['src/vendor/ui.mts'],
  bundle: true,
  // The UMD entry loads relative files through a dynamic require. Use the
  // ESM entry so every parser module is included in the standalone package.
  alias: { 'jsonc-parser': 'jsonc-parser/lib/esm/main.js' },
  platform: 'node',
  format: 'esm',
  target: 'node22',
  outfile: 'dist/vendor/ui.mjs',
  minify: true,
  metafile: true,
  banner: {
    js: 'import { createRequire as __homelabRequire } from "node:module"; const require = __homelabRequire(import.meta.url);',
  },
})

// Collect exact license notices for every npm package bundled into dist/vendor/ui.mjs.
const seen = new Map()
for (const inputPath of Object.keys(result.metafile.inputs)) {
  const full = resolve(inputPath)
  if (!full.includes('node_modules')) continue
  let dir = dirname(full)
  while (dir.includes('node_modules')) {
    const manifest = join(dir, 'package.json')
    if (existsSync(manifest)) {
      const pkg = JSON.parse(readFileSync(manifest, 'utf8'))
      if (pkg.name && pkg.version) {
        const key = `${pkg.name}@${pkg.version}`
        if (!seen.has(key)) {
          const licenseFile = readdirSync(dir).find(f => /^licen[cs]e/i.test(f))
          const text = licenseFile ? readFileSync(join(dir, licenseFile), 'utf8').trim() : `License: ${pkg.license ?? 'see package metadata'}`
          seen.set(key, { name: pkg.name, version: pkg.version, license: pkg.license ?? '', text })
        }
        break
      }
    }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
}

const notice = [
  'Third-party software notices for bundled CLI libraries in dist/vendor/ui.mjs',
  '',
  ...[...seen.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, info]) => [
    '========================================================================',
    `${info.name} ${info.version}${info.license ? ' (' + info.license + ')' : ''}`,
    '========================================================================',
    info.text,
    '',
  ].join('\n')),
].join('\n')

writeFileSync('dist/vendor/THIRD_PARTY_NOTICES.txt', notice)
