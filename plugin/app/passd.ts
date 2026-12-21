// The background program. It holds this Mac's connection, takes passes only
// from paired people, and keeps trying what is in the outbox until the other
// side has it, exactly once. It uses no model and calls nothing in Claude.

import { execFile, spawn } from 'node:child_process'
import { appendFile, mkdir, open, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { watch } from 'node:fs'
import { join } from 'node:path'
import { realpathSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { networkInterfaces } from 'node:os'
import { verify } from './keys.ts'
import {
  ALPN,
  bind,
  CHUNK,
  closeQuietly,
  connect,
  pairHost,
  readBytes,
  readFrame,
  sendBody,
  withTimeout,
  writeFrame,
} from './net.ts'
import type { Bi, Ep } from './net.ts'
import { ID, parseHeader, readHeader, summarize, unpack } from './pack.ts'
import { findClone, haveBlobs, repoOf } from './repo.ts'
import { defaultHome, readJson, store } from './store.ts'
import type { Outgoing } from './store.ts'
import type { Contact, PassRecord } from './types.ts'

export type Notify = (title: string, body: string) => void

export async function startPassd(opts: { home: string; notify: Notify; retryMs?: number }): Promise<{ stop(): Promise<void>; id: string }> {
  const s = store(opts.home)
  await s.init()
  const dev = await s.device()
  if (!dev) throw new Error('Pass is not set up on this Mac yet.')
  await claimPid(s.paths.pid)
  // Only half-received files are left over; anything else in tmp may be a
  // command's work in progress.
  await mkdir(s.paths.tmp, { recursive: true })
  for (const n of await readdir(s.paths.tmp).catch(() => [] as string[])) if (n.endsWith('.part')) await rm(join(s.paths.tmp, n), { force: true })
  let ep: Ep
  try {
    ep = await bind(dev.secret, [ALPN])
  } catch (e) {
    await rm(s.paths.pid, { force: true })
    throw e
  }
  const log = (line: string) => void appendFile(s.paths.log, `${new Date().toISOString()} ${line}\n`).catch(() => {})
  let stopped = false
  const inflight = new Set<string>()
  const receiving = new Set<string>() // pass ids, and the parent of a return, being taken in now
  const base = opts.retryMs ?? 5000
  log(`up as ${dev.name}`)

  // Incoming.
  void (async () => {
    while (!stopped) {
      const inc = await ep.acceptNext().catch(e => {
        log(`could not take a connection: ${(e as Error).message}`)
        return null
      })
      if (stopped) break
      if (!inc) {
        await new Promise(r => setTimeout(r, 1000))
        continue
      }
      void handle(inc).catch(e => log(`incoming failed: ${(e as Error).message}`))
    }
  })()

  async function handle(inc: NonNullable<Awaited<ReturnType<Ep['acceptNext']>>>) {
    const conn = await (await inc.accept()).connect()
    try {
      const remote = conn.remoteId().toString()
      const contact = (await s.contacts()).find(c => c.id === remote)
      if (!contact) {
        log(`refused a device that is not paired`)
        return
      }
      void kick(remote) // they are online, so try what is waiting for them
      const bi = await conn.acceptBi()
      const msg = await readFrame<{ t: string; [k: string]: unknown }>(bi)
      if (msg.t === 'offer') await receiveOffer(bi, msg as unknown as Offer, contact)
      else if (msg.t === 'close' && typeof msg.id === 'string' && ID.test(msg.id)) await receiveClose(bi, msg.id, contact)
      else await writeFrame(bi, { t: 'no', why: 'Unknown message.' })
      await bi.send.finish()
      await withTimeout(conn.closed(), 15_000, '').catch(() => {})
    } finally {
      closeQuietly(conn)
    }
  }

  type Offer = { t: 'offer'; id: string; header: string }

  async function receiveOffer(bi: Bi, msg: Offer, contact: Contact) {
    const no = (why: string) => writeFrame(bi, { t: 'no', why })
    let header
    try {
      header = parseHeader(Buffer.from(msg.header, 'base64'), verify)
    } catch (e) {
      return no((e as Error).message)
    }
    const m = header.manifest
    if (m.from.id !== contact.id) return no('Refused: the pass is not from the device that sent it.')
    if (m.to.id !== dev!.id) return no('Refused: the pass is for someone else.')
    const keys = [m.id, ...(m.parent ? [`parent-${m.parent}`] : [])]
    if (keys.some(k => receiving.has(k))) return writeFrame(bi, { t: 'later' })
    keys.forEach(k => receiving.add(k))
    try {
      await takeOffer(bi, header, contact)
    } finally {
      keys.forEach(k => receiving.delete(k))
    }
  }

  async function takeOffer(bi: Bi, header: ReturnType<typeof parseHeader>, contact: Contact) {
    const no = (why: string) => writeFrame(bi, { t: 'no', why })
    const m = header.manifest
    const had = await s.pass(m.id)
    if (had && had.dir === 'in') return writeFrame(bi, { t: 'have' })
    if (had) return no('Refused: an id already in use here.')
    let parent: PassRecord | null = null
    if (m.kind === 'return') {
      parent = m.parent ? await s.pass(m.parent) : null
      if (!parent || parent.dir !== 'out' || parent.peer.id !== contact.id) return no('Refused: a return for a pass that was not sent to them.')
      if (parent.state === 'closed') return no(`${dev!.name} closed this pass, so it cannot be sent back.`)
      if (parent.state === 'returned') return no('This pass was already sent back.')
    }
    // Entries this Mac already holds in git need not travel.
    let clone: string | null = null
    if (m.repo) {
      if (parent?.root) clone = (await repoOf(parent.root))?.top ?? null
      else clone = await findClone(m.repo.remote, (await s.config()).repos)
    }
    const skip: number[] = []
    if (clone) {
      const have = await haveBlobs(clone, m.files.map(f => f.blob)).catch(() => new Set<string>())
      m.files.forEach((f, i) => have.has(f.blob) && skip.push(i))
    }
    await writeFrame(bi, { t: 'want', skip })
    const part = join(s.paths.tmp, `${m.id}.${process.pid}.${Date.now()}.part`)
    const fh = await open(part, 'w')
    let kept = false
    try {
      await fh.write(header.line)
      const skipped = new Set(skip)
      for (let i = 0; i < m.files.length; i++) {
        const f = m.files[i]
        if (skipped.has(i)) {
          await blobInto(clone!, f.blob, fh)
          continue
        }
        let left = f.size
        while (left > 0) {
          const part = await readBytes(bi, Math.min(CHUNK, left))
          await fh.write(part)
          left -= part.length
        }
      }
      await fh.close()
      await unpack(part, null, verify) // every hash and the signature, again
      await mkdir(s.dir(m.id), { recursive: true })
      await rename(part, s.pkg(m.id))
      kept = true
      await s.saveManifest(m)
      const now = new Date().toISOString()
      await s.save({
        id: m.id,
        kind: m.kind,
        dir: 'in',
        state: 'delivered',
        peer: { name: contact.name, id: contact.id },
        direction: m.direction,
        mode: m.mode,
        created: m.created,
        updated: now,
        parent: m.parent,
        leftOut: [],
        // A return shows where its pass was sent from.
        ...(parent?.shows ? { shows: parent.shows } : {}),
        summary: { ...summarize(m), ...(m.kind === 'return' ? returnCounts(m) : {}) },
      })
      if (parent) await s.update(parent.id, r => ({ ...r, state: 'returned' }))
      await writeFrame(bi, { t: 'got' })
      log(`received ${m.kind} ${m.id} from ${contact.name}, ${skip.length} of ${m.files.length} files from git`)
      opts.notify(
        m.kind === 'return' ? `${contact.name} sent it back` : `${contact.name} passed you something`,
        m.direction,
      )
    } catch (e) {
      await fh.close().catch(() => {})
      log(`dropped ${m.id}: ${(e as Error).message}`)
      await writeFrame(bi, { t: 'bad', why: (e as Error).message }).catch(() => {})
    } finally {
      if (!kept) await rm(part, { force: true })
    }
  }

  async function receiveClose(bi: Bi, id: string, contact: Contact) {
    const r = await s.pass(id)
    if (r && r.peer.id === contact.id && r.state !== 'closed') {
      await s.update(id, x => ({ ...x, state: 'closed', closedBy: 'them' }))
      opts.notify(`${contact.name} closed the pass`, r.direction)
      log(`${contact.name} closed ${id}`)
    }
    await writeFrame(bi, { t: 'ok' })
  }

  // Outgoing.
  async function deliver(o: Outgoing) {
    if (inflight.has(o.id) || stopped) return
    inflight.add(o.id)
    let conn = null
    try {
      if (o.kind === 'pkg') {
        // Ended, discarded or already through while it waited: not sent.
        const now = await s.pass(o.pass)
        if (!now || now.state !== 'queued') {
          await s.sent(o.id)
          return
        }
      }
      conn = await connect(ep, o.to, ALPN)
      const bi = await conn.openBi()
      if (o.kind === 'pkg') {
        const file = s.pkg(o.pass)
        const header = await readHeader(file, verify)
        await writeFrame(bi, { t: 'offer', id: o.pass, header: header.line.toString('base64') })
        const r = await readFrame<{ t: string; skip?: number[]; why?: string }>(bi)
        if (r.t === 'no') {
          await s.update(o.pass, x => ({ ...x, state: 'draft', problem: r.why ?? 'They refused it.' }))
          await s.sent(o.id)
          log(`refused ${o.pass}: ${r.why}`)
          return
        }
        if (r.t === 'want') {
          await sendBody(bi, file, header, new Set(r.skip ?? []))
          await bi.send.finish()
          const g = await readFrame<{ t: string; why?: string }>(bi, 300_000)
          if (g.t !== 'got') throw new Error(g.why ?? 'They could not take it.')
        } else if (r.t === 'later') throw new Error('They are taking in something for this pass already.')
        else if (r.t !== 'have') throw new Error('An answer Pass does not know.')
      } else {
        await writeFrame(bi, { t: 'close', id: o.pass })
        await bi.send.finish()
        await readFrame(bi)
      }
      // The pass's state first, then the outbox: a crash between leaves an
      // item that the next start finds already through and drops.
      if (o.kind === 'pkg') {
        const rec = await s.update(o.pass, x => (x.state === 'queued' ? { ...x, state: 'delivered', problem: undefined } : x))
        if (rec?.kind === 'return' && rec.parent) await s.update(rec.parent, x => ({ ...x, state: 'returned' }))
        await s.sent(o.id)
        log(`delivered ${o.pass}`)
        if (rec) opts.notify(`${rec.peer.name} has it`, rec.direction)
      } else await s.sent(o.id)
    } catch (e) {
      if (o.kind === 'pkg' && (e as NodeJS.ErrnoException).code === 'ENOENT') {
        await s.update(o.pass, x => ({ ...x, state: 'draft', problem: 'Its package is missing. Discard it and pass again.' }))
        await s.sent(o.id)
        return
      }
      const attempts = o.attempts + 1
      const wait = Math.min(300_000, base * 2 ** Math.min(attempts - 1, 6))
      await s.setOutgoing({ ...o, attempts, next: Date.now() + wait }).catch(() => {})
      if (attempts === 1 || attempts % 10 === 0) log(`waiting to send ${o.pass}: ${(e as Error).message}`)
    } finally {
      closeQuietly(conn)
      inflight.delete(o.id)
    }
  }

  async function tick() {
    if (stopped) return
    const now = Date.now()
    for (const o of await s.outbox()) if (o.next <= now) void deliver(o)
  }

  async function kick(peer?: string) {
    for (const o of await s.outbox()) {
      if (!peer || o.to === peer) void deliver({ ...o, next: 0 })
    }
  }

  // A pass marked queued with nothing in the outbox (a crash while sending
  // was pressed) goes back in.
  const waiting = new Set((await s.outbox()).map(o => o.id))
  for (const r of await s.passes()) {
    if (r.dir === 'out' && r.state === 'queued' && !r.local && !waiting.has(`pkg-${r.id}`)) await s.enqueue({ kind: 'pkg', pass: r.id, to: r.peer.id })
  }

  const timer = setInterval(() => void tick(), Math.min(2000, base))
  const watcher = watch(s.paths.outbox, () => void tick())
  // Iroh's own network watcher fires without pause in this binding, so watch
  // the Mac's addresses instead and retry at once when they change.
  let lastNet = netKey()
  const netTimer = setInterval(() => {
    const now = netKey()
    if (now !== lastNet) {
      lastNet = now
      void kick()
    }
  }, 3000)
  void tick()

  // Pairing, when a command has left a code for it.
  let pairing: { code: string; stop: () => void } | null = null
  const pairTimer = setInterval(() => void checkPair(), 1000)
  async function checkPair() {
    const want = await readJson<{ code: string; until: number; account?: string } | null>(s.paths.pair, null)
    if (pairing && (!want || want.code !== pairing.code)) {
      pairing.stop()
      pairing = null
    }
    if (!want || pairing || want.until < Date.now()) {
      if (want && want.until < Date.now()) await rm(s.paths.pair, { force: true })
      return
    }
    let c: { name: string } = { name: '' }
    // Read the name fresh: /pass name can change it while passd runs.
    const me = (await s.device()) ?? dev!
    const host = pairHost(me, want.code, want.until - Date.now(), async them => {
      await rm(s.paths.pair, { force: true })
      c = await s.addContact(them, want.account)
    })
    pairing = { code: want.code, stop: host.stop }
    host.done.then(
      async () => {
        log(`paired with ${c.name}`)
        opts.notify('Paired', `You can pass to ${c.name} now.`)
        pairing = null
      },
      async () => {
        await rm(s.paths.pair, { force: true })
        pairing = null
      },
    )
  }

  return {
    id: dev.id,
    async stop() {
      stopped = true
      clearInterval(timer)
      clearInterval(pairTimer)
      watcher.close()
      pairing?.stop()
      clearInterval(netTimer)
      await ep.close().catch(() => {})
      if ((await readFile(s.paths.pid, 'utf8').catch(() => '')) === String(process.pid)) await rm(s.paths.pid, { force: true })
      log('down')
    },
  }
}

function netKey(): string {
  return Object.values(networkInterfaces())
    .flat()
    .filter(i => i && !i.internal)
    .map(i => i!.address)
    .sort()
    .join(',')
}

function returnCounts(m: { files: { role: string }[]; removed: string[] }) {
  return { changed: m.files.length, removed: m.removed.length }
}

async function blobInto(clone: string, blob: string, fh: Awaited<ReturnType<typeof open>>): Promise<void> {
  const child = spawn('git', ['cat-file', 'blob', blob], { cwd: clone })
  for await (const chunk of child.stdout) await fh.write(chunk as Buffer)
  const code: number = await new Promise(r => child.on('close', r))
  if (code !== 0) throw new Error('git could not read a file it said it had.')
}

/** Shows a normal Mac notification. Nothing in it is an instruction. */
export const macNotify: Notify = (title, body) => {
  if (process.env.PASS_QUIET) return
  const q = (t: string) => JSON.stringify(t.replace(/[\u0000-\u001f]/g, ' ').slice(0, 200))
  execFile('osascript', ['-e', `display notification ${q(body)} with title ${q(`Pass: ${title}`)}`], () => {})
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** One background program per home: the pid file is made only if none is running. */
async function claimPid(file: string): Promise<void> {
  for (let i = 0; i < 2; i++) {
    try {
      const fh = await open(file, 'wx')
      await fh.write(String(process.pid))
      await fh.close()
      return
    } catch {
      const pid = Number(await readFile(file, 'utf8').catch(() => '0'))
      if (pid && pid !== process.pid && isAlive(pid)) throw new Error('already running')
      await rm(file, { force: true })
    }
  }
  throw new Error('already running')
}

/** True when this module is the program being run, whatever the path looks like. */
export function isMain(url: string): boolean {
  try {
    return !!process.argv[1] && url === pathToFileURL(realpathSync(process.argv[1])).href
  } catch {
    return false
  }
}

/** Starts the background program for `home` unless it is already running. */
export async function ensurePassd(home: string): Promise<'running' | 'started'> {
  const s = store(home)
  const pid = Number(await readFile(s.paths.pid, 'utf8').catch(() => '0'))
  if (pid && isAlive(pid)) return 'running'
  const child = spawn(process.execPath, [fileURLToPath(new URL('./passd.ts', import.meta.url))], {
    detached: true,
    stdio: 'ignore',
    env: { ...process.env, PASS_HOME: home },
  })
  child.unref()
  for (let i = 0; i < 100; i++) {
    await new Promise(r => setTimeout(r, 100))
    const now = Number(await readFile(s.paths.pid, 'utf8').catch(() => '0'))
    if (now && isAlive(now)) return 'started'
  }
  throw new Error('The background program did not start. See passd.log.')
}

if (isMain(import.meta.url)) {
  const home = defaultHome()
  const d = await startPassd({ home, notify: macNotify }).catch(e => {
    if ((e as Error).message === 'already running') process.exit(0)
    throw e
  })
  const down = async () => {
    await d.stop()
    process.exit(0)
  }
  process.on('SIGTERM', down)
  process.on('SIGINT', down)
}
