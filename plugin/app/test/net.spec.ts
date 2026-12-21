import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtemp, readdir, stat, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { idOf, newSecret, signer } from '../keys.ts'
import { newCode, pairJoin } from '../net.ts'
import { pack, summarize } from '../pack.ts'
import { startPassd } from '../passd.ts'
import { newId, store, writeJson } from '../store.ts'
import type { Store } from '../store.ts'

const quiet = () => {}

async function home(name: string): Promise<Store> {
  const s = store(await mkdtemp(join(tmpdir(), `pass-home-${name}-`)))
  const secret = newSecret()
  await s.setDevice({ secret, id: idOf(secret), name })
  return s
}

async function until<T>(fn: () => Promise<T | null | undefined | false>, ms = 30_000): Promise<T> {
  const end = Date.now() + ms
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() > end) throw new Error('timed out')
    await new Promise(r => setTimeout(r, 100))
  }
}

/** Packs a pass from `a` to `b` and puts it in a's outbox, as Send does. */
async function queuePass(a: Store, b: Store, bytes = 1000): Promise<string> {
  const me = (await a.device())!
  const to = (await b.device())!
  const root = await mkdtemp(join(tmpdir(), 'pass-proj-'))
  await mkdir(join(root, 'ads'))
  await writeFile(join(root, 'ads/script.md'), 'Hook: a story for every shop.\n')
  await writeFile(join(root, 'ads/clip.bin'), randomBytes(bytes))
  const id = newId()
  const { manifest } = await pack(
    root,
    {
      id,
      kind: 'pass',
      from: { name: me.name, id: me.id },
      to: { name: to.name, id: to.id },
      created: new Date().toISOString(),
      direction: 'Workshop the scripts',
      mode: 'review',
      keys: [],
      note: 'Read ads/script.md.',
      removed: [],
    },
    [
      { path: 'ads/script.md', role: 'work' },
      { path: 'ads/clip.bin', role: 'media' },
    ],
    a.pkg(id),
    signer(me.secret),
  )
  await a.saveManifest(manifest)
  const now = new Date().toISOString()
  await a.save({
    id,
    kind: 'pass',
    dir: 'out',
    state: 'queued',
    peer: { name: to.name, id: to.id },
    direction: manifest.direction,
    mode: 'review',
    created: now,
    updated: now,
    root,
    leftOut: [],
    summary: summarize(manifest),
  })
  await a.enqueue({ kind: 'pkg', pass: id, to: to.id })
  return id
}

async function pairUp(a: Store, b: Store) {
  const code = newCode()
  await writeJson(a.paths.pair, { code, until: Date.now() + 60_000 })
  const bMe = (await b.device())!
  const them = await pairJoin(bMe, code)
  await b.addContact(them)
  await until(async () => (await a.contacts()).length === 1)
}

test('two homes pair with a code, then a pass goes and arrives once', async () => {
  const a = await home('Alex')
  const b = await home('Sam')
  const da = await startPassd({ home: a.home, notify: quiet, retryMs: 300 })
  const db = await startPassd({ home: b.home, notify: quiet, retryMs: 300 })
  try {
    await pairUp(a, b)
    assert.equal((await a.contacts())[0].name, 'Sam')
    assert.equal((await b.contacts())[0].name, 'Alex')
    assert.equal(await stat(a.paths.pair).catch(() => null), null, 'the code is spent')

    const id = await queuePass(a, b)
    const got = await until(async () => {
      const r = await b.pass(id)
      return r?.state === 'delivered' ? r : null
    })
    assert.equal(got.peer.name, 'Alex')
    await until(async () => (await a.pass(id))?.state === 'delivered')
    assert.deepEqual(await a.outbox(), [])

    // Sent again (as if the answer was lost): they say they have it, nothing doubles.
    await a.enqueue({ kind: 'pkg', pass: id, to: (await b.device())!.id })
    await until(async () => (await a.outbox()).length === 0)
    assert.equal((await b.passes()).length, 1)
  } finally {
    await da.stop()
    await db.stop()
  }
})

test('a wrong code finds no one', async () => {
  const a = await home('Alex')
  const b = await home('Sam')
  const da = await startPassd({ home: a.home, notify: quiet, retryMs: 300 })
  try {
    await writeJson(a.paths.pair, { code: newCode(), until: Date.now() + 60_000 })
    await assert.rejects(pairJoin((await b.device())!, newCode()), /No one is waiting/)
    assert.deepEqual(await a.contacts(), [])
  } finally {
    await da.stop()
  }
})

test('a device that is not paired is refused before anything is read', async () => {
  const b = await home('Sam')
  const c = await home('Stranger')
  // c thinks it knows b; b does not know c.
  await c.addContact({ name: 'Sam', id: (await b.device())!.id })
  const db = await startPassd({ home: b.home, notify: quiet, retryMs: 300 })
  const dc = await startPassd({ home: c.home, notify: quiet, retryMs: 300 })
  try {
    await queuePass(c, b)
    await until(async () => (await c.outbox())[0]?.attempts >= 1)
    assert.deepEqual(await b.passes(), [])
    assert.deepEqual(await readdir(b.paths.tmp), [])
  } finally {
    await db.stop()
    await dc.stop()
  }
})

test('the receiver starts after Send and still gets it, once', async () => {
  const a = await home('Alex')
  const b = await home('Sam')
  await a.addContact({ name: 'Sam', id: (await b.device())!.id })
  await b.addContact({ name: 'Alex', id: (await a.device())!.id })
  const da = await startPassd({ home: a.home, notify: quiet, retryMs: 300 })
  let db: Awaited<ReturnType<typeof startPassd>> | null = null
  try {
    const id = await queuePass(a, b)
    await until(async () => (await a.outbox())[0]?.attempts >= 1, 60_000) // asleep: it waits
    assert.equal((await a.pass(id))?.state, 'queued')
    db = await startPassd({ home: b.home, notify: quiet, retryMs: 300 })
    await until(async () => (await b.pass(id))?.state === 'delivered', 60_000)
    await until(async () => (await a.pass(id))?.state === 'delivered')
    assert.equal((await b.passes()).length, 1)
  } finally {
    await da.stop()
    await db?.stop()
  }
})

test('a connection cut halfway through leaves nothing on the other side', async () => {
  const a = await home('Alex')
  const b = await home('Sam')
  await a.addContact({ name: 'Sam', id: (await b.device())!.id })
  await b.addContact({ name: 'Alex', id: (await a.device())!.id })
  const db = await startPassd({ home: b.home, notify: quiet, retryMs: 300 })
  const id = await queuePass(a, b, 80 * 1024 * 1024)
  const da = await startPassd({ home: a.home, notify: quiet, retryMs: 300 })
  try {
    // Wait until bytes are arriving, then pull the plug on the sender.
    await until(async () => {
      for (const n of await readdir(b.paths.tmp)) if ((await stat(join(b.paths.tmp, n))).size > 1_000_000) return true
      return false
    }, 60_000)
    await da.stop()
    await until(async () => (await readdir(b.paths.tmp)).length === 0, 90_000)
    assert.equal(await b.pass(id), null)
    assert.equal((await a.pass(id))?.state, 'queued', 'still waiting to go')
  } finally {
    await db.stop()
  }
})
