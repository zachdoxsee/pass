// A full round trip between two separate Pass setups on this Mac. It builds a
// small sample project under /tmp, and each side gets its own home, its own
// background program (a separate process) and its own clone. Every step goes
// through cli.ts exactly as the plugin's buttons do.
//
//   node prove/two-setups.ts

import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const BASE = '/tmp/pass-two-setups'
const CLI = new URL('../cli.ts', import.meta.url).pathname
const t0 = Date.now()
const say = (m: string) => console.log(`${((Date.now() - t0) / 1000).toFixed(1).padStart(5)}s  ${m}`)

function cli(home: string, cmd: string, input: unknown = {}) {
  const r = spawnSync(process.execPath, ['--no-warnings', CLI, cmd], { input: JSON.stringify(input), env: { ...process.env, PASS_HOME: home, PASS_QUIET: '1' }, encoding: 'utf8' })
  const out = JSON.parse(r.stdout.trim().split('\n').pop() || '{}')
  if (!out.ok) throw new Error(`${cmd}: ${out.text}`)
  return out
}
const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
const state = (home: string, id: string) => JSON.parse(readFileSync(join(home, 'passes', id, 'state.json'), 'utf8'))
async function until(fn: () => boolean, what: string, ms = 120_000) {
  const end = Date.now() + ms
  while (!fn()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
    await new Promise(r => setTimeout(r, 200))
  }
}
const stopPassd = (home: string) => {
  try {
    process.kill(Number(readFileSync(join(home, 'passd.pid'), 'utf8')), 'SIGTERM')
  } catch {}
}

rmSync(BASE, { recursive: true, force: true })
mkdirSync(BASE, { recursive: true })
const alexHome = join(BASE, 'alex-home')
const samHome = join(BASE, 'sam-home')
const alexRoot = join(BASE, 'alex-shop')
const samClone = join(BASE, 'sam-shop')
const origin = join(BASE, 'origin.git')
const sample: Record<string, string> = {
  'guidelines/brand.md': '# Voice\nShort lines. Plain words. No hype.\n',
  'scripts/01-hook.md': 'HOOK: Every shop has a story, and yours starts with the first line, so make it count.\n',
  'scripts/02-cta.md': 'CTA: Visit the shop today, and see what is new this week.\n',
  'media/loop.mp4': 'not a real video\n',
  '.env.local': 'SHOP_KEY=1\n',
}

try {
  say('making a sample project')
  const seed = join(BASE, 'seed')
  for (const [f, text] of Object.entries(sample)) {
    mkdirSync(join(seed, f, '..'), { recursive: true })
    writeFileSync(join(seed, f), text)
  }
  writeFileSync(join(seed, '.gitignore'), '.env.local\nmedia/\n')
  git(BASE, 'init', '--quiet', '--bare', '-b', 'main', origin)
  git(seed, 'init', '--quiet', '-b', 'main')
  git(seed, 'add', '-A')
  git(seed, '-c', 'user.name=Pass', '-c', 'user.email=pass@example.com', 'commit', '--quiet', '-m', 'Sample')
  git(seed, 'push', '--quiet', origin, 'main')
  for (const d of [alexRoot, samClone]) execFileSync('git', ['clone', '--quiet', origin, d], { stdio: 'ignore' })
  for (const f of ['media/loop.mp4', '.env.local']) {
    mkdirSync(join(alexRoot, f, '..'), { recursive: true })
    writeFileSync(join(alexRoot, f), sample[f])
  }

  cli(alexHome, 'setup', { name: 'Alex' })
  cli(samHome, 'setup', { name: 'Sam' })
  writeFileSync(join(alexHome, 'config.json'), JSON.stringify({ repos: [], passesDir: join(BASE, 'alex-Passes') }))
  writeFileSync(join(samHome, 'config.json'), JSON.stringify({ repos: [samClone], passesDir: join(BASE, 'sam-Passes') }))
  say(`background programs: ${cli(alexHome, 'up').text} / ${cli(samHome, 'up').text}`)

  const code = cli(alexHome, 'pair').code
  say(`Alex's code ${code}`)
  say(cli(samHome, 'join', { code }).text)

  const p = cli(alexHome, 'prepare', {
    to: 'Sam',
    root: alexRoot,
    direction: 'Tighten the hooks and keep them true',
    mode: 'review',
    note: 'Read the brand voice first. Tighten the first line of each script so the hook lands in under two seconds, and keep every fact true. The loop is the look we want behind it.',
    files: [
      { path: 'guidelines/brand.md', role: 'read' },
      { path: 'scripts', role: 'work' },
      { path: 'media/loop.mp4', role: 'media' },
      { path: '.env.local', role: 'work' },
    ],
  })
  say(`prepare: ${p.text}`)

  say(cli(alexHome, 'send', { id: p.id }).text)
  await until(() => {
    try {
      return state(samHome, p.id).state === 'delivered'
    } catch {
      return false
    }
  }, 'the pass to arrive')
  const log = readFileSync(join(samHome, 'passd.log'), 'utf8')
  say(`Sam has it. ${/received pass \S+ from Alex, (.*)/.exec(log)?.[1] ?? ''}`)

  const a = cli(samHome, 'accept', { id: p.id })
  say(`accept: ${a.text}`)
  const folder = a.folder as string

  // Sam's Claude does the work: a real edit to each script's opening line.
  for (const f of ['01-hook.md', '02-cta.md']) {
    const file = join(folder, 'scripts', f)
    const text = readFileSync(file, 'utf8')
    writeFileSync(file, text.replace(/^(\w+: [^,.;:]+).*$/m, '$1.'))
  }
  writeFileSync(join(folder, 'scripts/NOTES.md'), 'Cut each opening line at its first clause so the hook lands fast.\n')
  const c = cli(samHome, 'close', { folder, note: 'Each opening line now stops at its first clause, so the hook lands in under two seconds. Facts unchanged. Notes in NOTES.md.' })
  say(`close: ${c.text}`)

  say(cli(samHome, 'send', { id: c.id }).text)
  let retId = ''
  await until(() => {
    const out = cli(alexHome, 'list')
    const m = /(\S+) return from Sam, delivered/.exec(out.text)
    if (m) retId = m[1]
    return !!m
  }, 'the return to arrive')
  say(`Alex has the return ${retId}`)

  const before = { status: git(alexRoot, 'status', '--porcelain'), head: git(alexRoot, 'rev-parse', 'HEAD'), index: readFileSync(join(alexRoot, '.git/index')).toString('base64') }
  const l = cli(alexHome, 'accept', { id: retId })
  say(`accept return: ${l.text}`)
  const after = { status: git(alexRoot, 'status', '--porcelain'), head: git(alexRoot, 'rev-parse', 'HEAD'), index: readFileSync(join(alexRoot, '.git/index')).toString('base64') }
  if (JSON.stringify(before) !== JSON.stringify(after)) throw new Error('Alex’s working files or index changed')
  say(`Alex's files and index unchanged. Branch ${l.landed} holds:\n${git(alexRoot, 'diff', '--stat', `HEAD...${l.landed}`)}`)
  say(`final states: Alex's pass ${state(alexHome, p.id).state}, Sam's pass ${state(samHome, p.id).state}`)
  say('ROUND TRIP OK')
} finally {
  stopPassd(alexHome)
  stopPassd(samHome)
}
