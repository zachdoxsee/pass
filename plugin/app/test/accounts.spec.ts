// Akimbo accounts: one Pass identity per Mac, cards that show only in the
// accounts they belong to, and passes between accounts that never leave it.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { accountOf, accounts } from '../accounts.ts'
import * as core from '../core.ts'
import { store, writeJson } from '../store.ts'

/** A fake Akimbo home with Personal (the normal Claude) and `others`. */
async function akimbo(base: string, others: Record<string, string>) {
  const home = join(base, 'Akimbo')
  await mkdir(join(home, '.profiles'), { recursive: true })
  await writeFile(join(home, '.main.conf'), "NAME='Personal'\nCOLOR=D97757\n")
  for (const [name, conf] of Object.entries(others)) await writeFile(join(home, '.profiles', `${name}.conf`), conf)
  process.env.AKIMBO_HOME = home
  return home
}

test('accounts come from Akimbo, three or four as easily as two', async () => {
  const base = await mkdtemp(join(tmpdir(), 'pass-acct-'))
  const home = await akimbo(base, {
    Work: 'COLOR=3B82F6\nDATA_DIR=/Users/z/Claude-Second\n',
    'Side Gig': 'COLOR=10B981\nDATA_DIR=/Users/z/My\\ Data\n',
    Lab: 'COLOR=F59E0B\n',
  })
  const list = await accounts()
  assert.deepEqual(list.map(a => a.name), ['Personal', 'Lab', 'Side Gig', 'Work'])
  assert.equal(list.find(a => a.name === 'Side Gig')!.dataDir, '/Users/z/My Data')
  assert.equal(list.find(a => a.name === 'Lab')!.dataDir, join(home, 'Lab'))
  // A terminal opened with an Akimbo alias (claude-lab) is in that account.
  assert.equal(await accountOf({ AKIMBO_HOME: home, CLAUDE_CONFIG_DIR: join(home, '.cli', 'Lab') }), 'Lab')
  // A plain terminal is in none, so it shows every card.
  assert.equal(await accountOf({ AKIMBO_HOME: home }), null)
  // No Akimbo: no accounts, and nothing changes.
  assert.deepEqual(await accounts({ AKIMBO_HOME: join(base, 'none') }), [])
})

test('a person shows in the accounts they were paired from', async () => {
  const base = await mkdtemp(join(tmpdir(), 'pass-acct-'))
  const s = store(join(base, 'home'))
  await core.setup(s.home, { name: 'Alex' })
  await s.addContact({ name: 'Sam', id: 'c1' }, 'Work')
  assert.deepEqual((await s.contact('sam'))!.accounts, ['Work'])
  // Pairing again from another account, or /pass here, adds it.
  await s.addContact({ name: 'Sam', id: 'c1' }, 'Personal')
  assert.deepEqual((await s.contact('sam'))!.accounts, ['Work', 'Personal'])
  await s.addContact({ name: 'Dana', id: 'd1' }, 'Lab')
  await s.showIn('dana', 'Work')
  assert.deepEqual((await s.contact('dana'))!.accounts, ['Lab', 'Work'])
  // Paired from a plain terminal: everywhere.
  await s.addContact({ name: 'Eve', id: 'e1' })
  assert.equal((await s.contact('eve'))!.accounts, undefined)
  // A waiting pass from Sam is drawn in his accounts only.
  await s.save({
    id: 'inpass001', kind: 'pass', dir: 'in', state: 'delivered', peer: { name: 'Sam', id: 'c1' }, direction: 'x', mode: 'review',
    created: '', updated: '', leftOut: [], summary: { files: 1, pages: 0, media: 0, bytes: 1, tokens: 1 },
  })
  const cards = JSON.parse(await readFile(s.paths.cards, 'utf8'))
  assert.deepEqual(cards.passes[0].shows, ['Work', 'Personal'])
})

test('a pass between two accounts on one Mac, there and back, with nothing sent anywhere', async () => {
  const base = await mkdtemp(join(tmpdir(), 'pass-acct-'))
  await akimbo(base, { Work: 'COLOR=3B82F6\n', Lab: 'COLOR=F59E0B\n' })
  const s = store(join(base, 'home'))
  await core.setup(s.home, { name: 'Alex' })
  await writeJson(s.paths.config, { repos: [], passesDir: join(base, 'Passes') })
  const root = join(base, 'proj')
  await mkdir(join(root, 'scripts'), { recursive: true })
  await writeFile(join(root, 'scripts/hook.md'), 'HOOK: one.\n')

  await assert.rejects(core.prepare(s.home, { to: 'Personal', direction: 'x', note: '', files: [{ path: 'scripts', role: 'work' }], root }, 'Personal'), /already/)
  const p = await core.prepare(s.home, { to: 'work', direction: 'Tighten the hook', note: 'Shorter.', files: [{ path: 'scripts', role: 'work' }], root }, 'Personal')
  assert.match(p.text, /Draft for Work/)
  const sent = await core.send(s.home, { id: p.id as string })
  assert.match(sent.text, /Passed to Work/)
  assert.deepEqual(await s.outbox(), [], 'nothing waits to go over the network')
  const all = await s.passes()
  const inc = all.find(r => r.dir === 'in')!
  assert.equal(inc.state, 'delivered')
  assert.deepEqual(inc.shows, ['Work'], 'it shows in Work only')
  assert.equal(inc.peer.name, 'Personal')
  assert.deepEqual((await s.pass(p.id as string))!.shows, ['Personal'], 'the sent card stays in Personal')

  const a = await core.accept(s.home, { id: inc.id })
  assert.match(a.message as string, /Personal passed you this: Tighten the hook/)
  const folder = a.folder as string
  await writeFile(join(folder, 'scripts/hook.md'), 'HOOK: shorter.\n')
  const c = await core.close(s.home, { folder, note: 'Shorter now.' }, 'Work')
  assert.match(c.text, /Return for Personal.*1 changed/)
  assert.deepEqual((await s.pass(c.id as string))!.shows, ['Work'])
  await core.send(s.home, { id: c.id as string })
  const ret = (await s.passes()).find(r => r.dir === 'in' && r.kind === 'return')!
  assert.deepEqual(ret.shows, ['Personal'], 'the return comes back to Personal')
  assert.equal((await s.pass(inc.id))!.state, 'returned')
  const landed = await core.accept(s.home, { id: ret.id })
  assert.equal(await readFile(join(landed.landed as string, 'scripts/hook.md'), 'utf8'), 'HOOK: shorter.\n')
  assert.equal(await readFile(join(root, 'scripts/hook.md'), 'utf8'), 'HOOK: one.\n', 'the sender’s file is untouched')
  assert.equal((await s.pass(p.id as string))!.state, 'closed')
})

test('closing a pass between accounts tells the other side at once', async () => {
  const base = await mkdtemp(join(tmpdir(), 'pass-acct-'))
  await akimbo(base, { Work: 'COLOR=3B82F6\n' })
  const s = store(join(base, 'home'))
  await core.setup(s.home, { name: 'Alex' })
  const root = join(base, 'proj')
  await mkdir(root, { recursive: true })
  await writeFile(join(root, 'a.md'), 'a\n')
  const p = await core.prepare(s.home, { to: 'Work', direction: 'Look', note: '', files: [{ path: 'a.md', role: 'work' }], root }, 'Personal')
  await core.send(s.home, { id: p.id as string })
  const inc = (await s.passes()).find(r => r.dir === 'in')!
  await core.end(s.home, { id: p.id as string })
  assert.equal((await s.pass(inc.id))!.state, 'closed')
  assert.equal((await s.pass(inc.id))!.closedBy, 'them')
  await assert.rejects(core.accept(s.home, { id: inc.id }), /closed it/)
})
