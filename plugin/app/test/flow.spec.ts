import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import * as core from '../core.ts'
import { startPassd } from '../passd.ts'
import { store, writeJson } from '../store.ts'
import type { Store } from '../store.ts'

const quiet = () => {}
const sh = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }).trim()

async function until<T>(fn: () => Promise<T | null | undefined | false>, ms = 30_000): Promise<T> {
  const end = Date.now() + ms
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() > end) throw new Error('timed out')
    await new Promise(r => setTimeout(r, 100))
  }
}

async function twoMacs() {
  const base = await mkdtemp(join(tmpdir(), 'pass-flow-'))
  const make = async (name: string) => {
    const home = join(base, `home-${name}`)
    const s = store(home)
    await core.setup(home, { name })
    await writeJson(s.paths.config, { repos: [], passesDir: join(base, `Passes-${name}`) })
    return s
  }
  const alex = await make('Alex')
  const sam = await make('Sam')
  const dz = await startPassd({ home: alex.home, notify: quiet, retryMs: 300 })
  const dc = await startPassd({ home: sam.home, notify: quiet, retryMs: 300 })
  const { code } = (await core.pair(alex.home)) as unknown as { code: string }
  await core.join_(sam.home, { code })
  await until(async () => (await alex.contacts()).length === 1)
  return { base, alex, sam, stop: async () => (await dz.stop(), await dc.stop()) }
}

async function delivered(s: Store, kind: 'pass' | 'return') {
  return until(async () => (await s.passes()).find(r => r.dir === 'in' && r.kind === kind && r.state === 'delivered'))
}

const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex')

/** The ad project: guidelines to read, scripts to work on, a video for reference. */
async function adProject(root: string) {
  await mkdir(join(root, 'guidelines'), { recursive: true })
  await mkdir(join(root, 'scripts'), { recursive: true })
  await mkdir(join(root, 'media'), { recursive: true })
  await writeFile(join(root, 'guidelines/brand.md'), '# Voice\nShort lines. Real stories. No hype.\n')
  await writeFile(join(root, 'scripts/01-hook.md'), 'HOOK: Your shop has a story.\n')
  await writeFile(join(root, 'scripts/02-cta.md'), 'CTA: Find yours.\n')
  await writeFile(join(root, 'scripts/03-old.md'), 'An old idea.\n')
  await writeFile(join(root, 'media/ref.mp4'), randomBytes(300_000))
  await writeFile(join(root, '.env.local'), 'NOT_READ=1\n')
}

const adFiles = [
  { path: 'guidelines', role: 'read' as const },
  { path: 'scripts', role: 'work' as const },
  { path: 'media/ref.mp4', role: 'media' as const },
  { path: '.env.local', role: 'work' as const },
]

test('the whole round trip, plain folders', async () => {
  const { base, alex, sam, stop } = await twoMacs()
  try {
    const root = join(base, 'shop')
    await adProject(root)
    const p = await core.prepare(alex.home, { to: 'sam', direction: 'Workshop the hook and CTA', note: 'Tighten the hook. Keep the brand voice.', files: adFiles, root })
    assert.match(p.text, /Draft for Sam.*5 files \(3 to work on, 1 to read, 1 media\)/)
    assert.match(p.text, /\.env\.local \(a key file, kept out by its name\)/)
    assert.ok(p.text.split('\n').length <= 2, 'a few lines')
    const id = p.id as string
    assert.equal((await sam.passes()).length, 0, 'nothing goes before Send')

    await core.send(alex.home, { id })
    const inc = await delivered(sam, 'pass')
    assert.equal(inc.id, id)
    // Two presses at once (a double click, or two sessions): it opens once.
    const both = await Promise.allSettled([core.accept(sam.home, { id }), core.accept(sam.home, { id })])
    assert.equal(both.filter(x => x.status === 'fulfilled').length, 1, 'accepted exactly once')
    const a = (both.find(x => x.status === 'fulfilled') as PromiseFulfilledResult<Awaited<ReturnType<typeof core.accept>>>).value
    const folder = a.folder as string
    assert.equal((await readdir(dirname(folder))).length, 1, 'one folder, not two')
    assert.equal(await readFile(join(folder, 'scripts/01-hook.md'), 'utf8'), 'HOOK: Your shop has a story.\n')
    assert.equal(await lstat(join(folder, '.env.local')).catch(() => null), null)
    assert.match(a.message as string, /Alex passed you this: Workshop the hook and CTA/)
    assert.match(a.link as string, /^claude:\/\/code\/new\?folder=/)

    // Sam works: changes one script, adds one, deletes one, adds a key file.
    await writeFile(join(folder, 'scripts/01-hook.md'), 'HOOK: Every shop deserves a story.\n')
    await writeFile(join(folder, 'scripts/04-new.md'), 'A new angle.\n')
    await rm(join(folder, 'scripts/03-old.md'))
    await writeFile(join(folder, '.env'), 'SAM_KEY=1\n')
    const c = await core.close(sam.home, { folder: join(folder, 'scripts'), note: 'Hook is tighter. Added a new angle, cut the old one.' })
    assert.match(c.text, /1 changed, 1 new, 1 removed/)
    const back = await sam.manifest(c.id as string)
    assert.deepEqual(back!.files.map(f => f.path), ['scripts/01-hook.md', 'scripts/04-new.md'])
    assert.deepEqual(back!.removed, ['scripts/03-old.md'])

    await core.send(sam.home, { id: c.id as string })
    const ret = await delivered(alex, 'return')
    await until(async () => (await sam.pass(id))?.state === 'returned')
    const landed = await core.accept(alex.home, { id: ret.id })
    const dest = landed.landed as string
    assert.ok(dest.startsWith(join(root, 'passes')))
    assert.equal(await readFile(join(dest, 'scripts/01-hook.md'), 'utf8'), 'HOOK: Every shop deserves a story.\n')
    assert.match(await readFile(join(dest, 'RETURN-NOTE.md'), 'utf8'), /Removed:\n- scripts\/03-old\.md/)
    assert.equal(await readFile(join(root, 'scripts/01-hook.md'), 'utf8'), 'HOOK: Your shop has a story.\n', 'the sender’s own file is untouched')
    assert.equal((await alex.pass(id))?.state, 'closed')
  } finally {
    await stop()
  }
})

test('a shared repo: the receiver works in their own clone, the return lands as a branch', async () => {
  const { base, alex, sam, stop } = await twoMacs()
  try {
    const origin = join(base, 'origin.git')
    sh(base, 'init', '--quiet', '--bare', '-b', 'main', origin)
    const root = join(base, 'alex-shop')
    execFileSync('git', ['clone', '--quiet', origin, root], { stdio: 'ignore' })
    await adProject(root)
    await writeFile(join(root, '.gitignore'), '.env*\nnode_modules/\n')
    await writeFile(join(root, 'run.sh'), '#!/bin/sh\necho hi\n', { mode: 0o755 })
    sh(root, 'add', '-A')
    sh(root, 'commit', '--quiet', '-m', 'start')
    sh(root, 'push', '--quiet', 'origin', 'main')
    await writeFile(join(root, 'scripts/02-cta.md'), 'CTA: Find yours today.\n') // not committed yet

    const clone = join(base, 'sam-shop')
    sh(base, 'clone', '--quiet', origin, clone)
    await writeFile(join(clone, '.env.local'), 'SAM_OWN=1\n')
    await mkdir(join(clone, 'node_modules/x'), { recursive: true })
    await sam.remember(clone)

    const p = await core.prepare(alex.home, { to: 'Sam', direction: 'Make the scripts land', note: 'Go.', mode: 'make', files: [{ path: 'scripts', role: 'work' }, { path: 'run.sh', role: 'work' }], root })
    await core.send(alex.home, { id: p.id as string })
    await delivered(sam, 'pass')
    const log = await readFile(sam.paths.log, 'utf8')
    assert.match(log, /3 of 4 files from git/, 'unchanged files came from Sam’s own clone')

    const a = await core.accept(sam.home, { id: p.id as string })
    const folder = a.folder as string
    assert.match(a.text, /worktree of your clone on branch pass\/\w+, with your own node_modules and \.env files linked in|worktree of your clone on branch pass\/\w+, with your own \.env files and node_modules linked in/)
    assert.equal(await readFile(join(folder, 'scripts/02-cta.md'), 'utf8'), 'CTA: Find yours today.\n', 'Alex’s uncommitted change came across')
    assert.equal(await readlink(join(folder, '.env.local')), join(await realpath(clone), '.env.local'), 'his own key file, linked, never copied')
    assert.ok((await lstat(join(folder, 'node_modules'))).isSymbolicLink())

    await writeFile(join(folder, 'scripts/01-hook.md'), 'HOOK: Tell your story.\n')
    await writeFile(join(folder, 'run.sh'), '#!/bin/sh\necho hello\n')
    await writeFile(join(folder, 'notes.md'), 'New file outside the pass.\n')
    const c = await core.close(sam.home, { folder, note: 'Done.' })
    assert.match(c.text, /2 changed, 1 new, 0 removed/)
    await core.send(sam.home, { id: c.id as string })
    const ret = await delivered(alex, 'return')

    const statusBefore = sh(root, 'status', '--porcelain')
    const indexBefore = sha(await readFile(join(root, '.git/index')))
    const headBefore = sh(root, 'rev-parse', 'HEAD')
    const landed = await core.accept(alex.home, { id: ret.id })
    const branch = landed.landed as string
    assert.equal(branch, `pass/${p.id}`)
    assert.equal(sh(root, 'status', '--porcelain'), statusBefore, 'working files untouched')
    assert.equal(sha(await readFile(join(root, '.git/index'))), indexBefore, 'index untouched')
    assert.equal(sh(root, 'rev-parse', 'HEAD'), headBefore)
    assert.equal(sh(root, 'show', `${branch}:scripts/01-hook.md`), 'HOOK: Tell your story.')
    assert.equal(sh(root, 'show', `${branch}:scripts/02-cta.md`), 'CTA: Find yours today.')
    assert.equal(sh(root, 'show', `${branch}:notes.md`), 'New file outside the pass.')
    assert.match(sh(root, 'ls-tree', branch, 'run.sh'), /^100755 /, 'the script stays runnable')
    assert.deepEqual(sh(root, 'diff', '--name-only', `HEAD...${branch}`).split('\n').sort(), ['notes.md', 'run.sh', 'scripts/01-hook.md', 'scripts/02-cta.md'])
  } finally {
    await stop()
  }
})

test('the sender closes while the receiver works: files stay, sending back is refused', async () => {
  const { base, alex, sam, stop } = await twoMacs()
  try {
    const root = join(base, 'proj')
    await adProject(root)
    const p = await core.prepare(alex.home, { to: 'Sam', direction: 'Look at the hook', note: 'Quick look.', files: [{ path: 'scripts', role: 'work' }], root })
    await core.send(alex.home, { id: p.id as string })
    await delivered(sam, 'pass')
    const a = await core.accept(sam.home, { id: p.id as string })
    await writeFile(join(a.folder as string, 'scripts/01-hook.md'), 'changed\n')

    const e = await core.end(alex.home, { id: p.id as string })
    assert.match(e.text, /Sam keeps their copy but cannot send it back/)
    await until(async () => (await sam.pass(p.id as string))?.state === 'closed')
    assert.equal((await sam.pass(p.id as string))?.closedBy, 'them')
    assert.equal(await readFile(join(a.folder as string, 'scripts/01-hook.md'), 'utf8'), 'changed\n', 'his work is kept')
    await assert.rejects(core.close(sam.home, { folder: a.folder as string, note: 'x' }), /Alex closed this pass, so it cannot be sent back/)

    // A return made just before the close is refused on arrival.
    const p2 = await core.prepare(alex.home, { to: 'Sam', direction: 'Second look', note: 'x', files: [{ path: 'scripts', role: 'work' }], root })
    await core.send(alex.home, { id: p2.id as string })
    await delivered(sam, 'pass')
    const a2 = await core.accept(sam.home, { id: p2.id as string })
    await writeFile(join(a2.folder as string, 'scripts/01-hook.md'), 'x\n')
    const c2 = await core.close(sam.home, { folder: a2.folder as string, note: 'x' })
    await alex.update(p2.id as string, r => ({ ...r, state: 'closed', closedBy: 'me' })) // closed, and the close message not yet out
    await core.send(sam.home, { id: c2.id as string })
    const r2 = await until(async () => {
      const r = await sam.pass(c2.id as string)
      return r?.problem ? r : null
    })
    assert.match(r2.problem!, /closed this pass/)
    assert.equal((await alex.passes()).filter(r => r.kind === 'return').length, 0)
  } finally {
    await stop()
  }
})

test('the cards file holds what the plugin draws, and every answer is short', async () => {
  const { base, alex, stop } = await twoMacs()
  try {
    const root = join(base, 'proj')
    await adProject(root)
    const p = await core.prepare(alex.home, { to: 'Sam', direction: 'Look', note: 'Read this first.', files: [{ path: 'scripts', role: 'work' }], root })
    const cards = JSON.parse(await readFile(alex.paths.cards, 'utf8'))
    assert.equal(cards.me.name, 'Alex')
    assert.deepEqual(cards.contacts, ['Sam'])
    assert.equal(cards.passes[0].id, p.id)
    assert.equal(cards.passes[0].note, 'Read this first.')
    assert.equal(cards.passes[0].files.length, 3)
    const l = await core.list(alex.home)
    assert.ok(l.text.split('\n').length <= 3)
    await core.discard(alex.home, { id: p.id as string })
    assert.deepEqual(await readdir(join(alex.home, 'passes')), [])
  } finally {
    await stop()
  }
})

test('a repo with no remote still gets the return on a branch, never among its files', async () => {
  const { base, alex, sam, stop } = await twoMacs()
  try {
    const root = join(base, 'local-only')
    await adProject(root)
    const g = (...a: string[]) => execFileSync('git', a, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    g('init', '-q', '-b', 'main')
    g('-c', 'user.name=Z', '-c', 'user.email=z@x', 'add', 'guidelines', 'scripts', 'media')
    g('-c', 'user.name=Z', '-c', 'user.email=z@x', 'commit', '-qm', 'start')
    const p = await core.prepare(alex.home, { to: 'Sam', direction: 'Tighten it', note: 'Go.', files: adFiles, root })
    await core.send(alex.home, { id: p.id as string })
    await delivered(sam, 'pass')
    const a = await core.accept(sam.home, { id: p.id as string })
    await writeFile(join(a.folder as string, 'scripts/01-hook.md'), 'HOOK: tighter.\n')
    const c = await core.close(sam.home, { folder: a.folder as string, note: 'Tighter.' })
    await core.send(sam.home, { id: c.id as string })
    const ret = await delivered(alex, 'return')
    const status = g('status', '--porcelain')
    const landed = await core.accept(alex.home, { id: ret.id })
    assert.equal(landed.landed, `pass/${p.id}`)
    assert.equal(g('status', '--porcelain'), status, 'nothing new among the sender’s files')
    assert.equal(g('show', `pass/${p.id}:scripts/01-hook.md`), 'HOOK: tighter.')
  } finally {
    await stop()
  }
})
