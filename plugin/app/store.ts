// Everything one Mac knows, as files under its home (~/.pass by default).
// Each write goes to a temporary name and is renamed into place, so a reader
// never sees half a file. Changes to one pass take a short lock, so the
// background program and a command never undo each other.

import { randomBytes } from 'node:crypto'
import { mkdir, open, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Contact, Manifest, PassRecord } from './types.ts'

export type Device = { secret: string; id: string; name: string }
export type Outgoing = { id: string; kind: 'pkg' | 'close'; pass: string; to: string; attempts: number; next: number }
export type Config = { repos: string[] }

export function defaultHome(): string {
  return process.env.PASS_HOME || join(homedir(), '.pass')
}

export function newId(): string {
  const abc = 'abcdefghijkmnpqrstuvwxyz23456789'
  const bytes = randomBytes(10)
  let s = ''
  for (const b of bytes) s += abc[b & 31]
  return s
}

export async function writeJson(file: string, value: unknown, mode = 0o644): Promise<void> {
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  await writeFile(tmp, JSON.stringify(value, null, 1) + '\n', { mode })
  await rename(tmp, file)
}

export async function readJson<T>(file: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await readFile(file, 'utf8')) as T
  } catch {
    return fallback
  }
}

export function store(home: string = defaultHome()) {
  const p = {
    device: join(home, 'device.json'),
    contacts: join(home, 'contacts.json'),
    config: join(home, 'config.json'),
    passes: join(home, 'passes'),
    outbox: join(home, 'outbox'),
    tmp: join(home, 'tmp'),
    pair: join(home, 'pair.json'),
    cards: join(home, 'cards.json'),
    pid: join(home, 'passd.pid'),
    log: join(home, 'passd.log'),
  }

  const dirOf = (id: string) => join(p.passes, id)

  async function lock<T>(name: string, fn: () => Promise<T>): Promise<T> {
    const file = join(home, `${name}.lock`)
    const until = Date.now() + 10_000
    for (;;) {
      try {
        const fh = await open(file, 'wx')
        await fh.close()
        break
      } catch {
        if (Date.now() > until) await rm(file, { force: true }) // a lock left by a crash
        await new Promise(r => setTimeout(r, 15))
      }
    }
    try {
      return await fn()
    } finally {
      await rm(file, { force: true })
    }
  }

  const s = {
    home,
    paths: p,
    async init(): Promise<void> {
      await mkdir(home, { recursive: true, mode: 0o700 })
      for (const d of [p.passes, p.outbox, p.tmp]) await mkdir(d, { recursive: true })
    },

    device: () => readJson<Device | null>(p.device, null),
    async setDevice(d: Device): Promise<void> {
      await s.init()
      await writeJson(p.device, d, 0o600)
      await s.cards()
    },

    contacts: () => readJson<Contact[]>(p.contacts, []),
    /** Adds a person, or, when they are already paired, adds `account` to
     *  where their passes show. */
    async addContact(c: { name: string; id: string }, account?: string | null): Promise<Contact> {
      return lock('contacts', async () => {
        const all = await s.contacts()
        const had = all.find(x => x.id === c.id)
        const list = all.filter(x => x.id !== c.id)
        let contact: Contact
        if (had) {
          const accounts = !had.accounts || !account ? undefined : [...new Set([...had.accounts, account])]
          contact = { ...had, ...(accounts ? { accounts } : {}) }
          if (!accounts) delete contact.accounts
        } else {
          let name = c.name.trim() || 'Someone'
          const taken = new Set(list.map(x => x.name.toLowerCase()))
          for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${c.name} (${n})`
          contact = { name, id: c.id, pairedAt: new Date().toISOString(), ...(account ? { accounts: [account] } : {}) }
        }
        await writeJson(p.contacts, [...list, contact])
        await s.cards()
        return contact
      })
    },
    /** Shows a person's passes in `account` too. */
    async showIn(nameOrId: string, account: string): Promise<Contact | null> {
      const c = await s.contact(nameOrId)
      if (!c) return null
      if (!c.accounts) return c // already shows everywhere
      return s.addContact(c, account)
    },
    async contact(nameOrId: string): Promise<Contact | null> {
      const list = await s.contacts()
      const k = nameOrId.trim().toLowerCase()
      return list.find(c => c.id === nameOrId) ?? list.find(c => c.name.toLowerCase() === k) ?? null
    },

    config: () => readJson<Config>(p.config, { repos: [] }),
    async remember(clone: string): Promise<void> {
      const c = await s.config()
      if (!c.repos.includes(clone)) await writeJson(p.config, { ...c, repos: [clone, ...c.repos].slice(0, 50) })
    },

    pkg: (id: string) => join(dirOf(id), 'package.pass'),
    dir: dirOf,
    pass: (id: string) => readJson<PassRecord | null>(join(dirOf(id), 'state.json'), null),
    async passes(): Promise<PassRecord[]> {
      let ids: string[] = []
      try {
        ids = await readdir(p.passes)
      } catch {}
      const all = await Promise.all(ids.map(id => s.pass(id)))
      return all.filter((r): r is PassRecord => r !== null).sort((a, b) => (a.updated < b.updated ? 1 : -1))
    },
    manifest: (id: string) => readJson<Manifest | null>(join(dirOf(id), 'manifest.json'), null),
    async saveManifest(m: Manifest, id = m.id): Promise<void> {
      await mkdir(dirOf(id), { recursive: true })
      await writeJson(join(dirOf(id), 'manifest.json'), m)
    },
    async save(rec: PassRecord): Promise<void> {
      await mkdir(dirOf(rec.id), { recursive: true })
      await writeJson(join(dirOf(rec.id), 'state.json'), { ...rec, updated: new Date().toISOString() })
      await s.cards()
    },
    /** Changes one pass under its lock. `fn` returns the new record, or null to leave it. */
    async update(id: string, fn: (r: PassRecord) => PassRecord | null): Promise<PassRecord | null> {
      return lock(`pass-${id}`, async () => {
        const r = await s.pass(id)
        if (!r) return null
        const next = fn(r)
        if (next) await s.save(next)
        return next ?? r
      })
    },
    async drop(id: string): Promise<void> {
      await rm(dirOf(id), { recursive: true, force: true })
      await s.cards()
    },

    async outbox(): Promise<Outgoing[]> {
      let names: string[] = []
      try {
        names = (await readdir(p.outbox)).filter(n => n.endsWith('.json'))
      } catch {}
      const all = await Promise.all(names.map(n => readJson<Outgoing | null>(join(p.outbox, n), null)))
      return all.filter((o): o is Outgoing => o !== null)
    },
    async enqueue(o: Omit<Outgoing, 'id' | 'attempts' | 'next'>): Promise<void> {
      await s.init()
      const id = `${o.kind}-${o.pass}`
      await writeJson(join(p.outbox, `${id}.json`), { ...o, id, attempts: 0, next: 0 })
    },
    /** Updates a waiting item, never bringing back one that was sent or taken back. */
    async setOutgoing(o: Outgoing): Promise<void> {
      const file = join(p.outbox, `${o.id}.json`)
      await lock(`out-${o.id}`, async () => {
        if (await readJson<Outgoing | null>(file, null)) await writeJson(file, o)
      })
    },
    async sent(id: string): Promise<void> {
      await lock(`out-${id}`, () => rm(join(p.outbox, `${id}.json`), { force: true }))
    },

    /** Rewrites cards.json, the one file the plugin reads to draw. */
    async cards(): Promise<void> {
      await mkdir(home, { recursive: true })
      const device = await s.device()
      const passes = await s.passes()
      const notes: Record<string, { note: string; files: { path: string; role: string; size: number }[] }> = {}
      for (const r of passes) {
        if (['draft', 'delivered', 'accepted'].includes(r.state)) {
          const m = await s.manifest(r.id)
          if (m) notes[r.id] = { note: m.note, files: m.files.slice(0, 60).map(f => ({ path: f.path, role: f.role, size: f.size })) }
        }
      }
      const contacts = await s.contacts()
      const byId = new Map(contacts.map(c => [c.id, c]))
      // A pass from a person shows in the accounts they were paired from.
      const shows = (r: PassRecord) => r.shows ?? (r.dir === 'in' && !r.local ? byId.get(r.peer.id)?.accounts : undefined)
      await writeJson(p.cards, {
        v: 1,
        me: device ? { name: device.name, id: device.id } : null,
        contacts: contacts.map(c => c.name),
        passes: passes.map(r => ({ ...r, shows: shows(r), ...(notes[r.id] ?? {}) })),
      })
    },
  }
  return s
}

export type Store = ReturnType<typeof store>
