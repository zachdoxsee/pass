// The package: one line of signed JSON, then each file's bytes in the order
// the manifest lists them. Packing reads each file once, snapshotting it, so
// what is sent is what the card showed. Unpacking writes into a fresh folder
// and renames it into place only when every hash and the signature pass.

import { createHash } from 'node:crypto'
import { mkdir, open, readdir, realpath, lstat, rename, rm, stat } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import { dirname, isAbsolute, join, normalize, relative, sep } from 'node:path'
import { findSecret, isBinary, secretByName } from './secrets.ts'
import type { Entry, Left, Manifest, Role, Summary } from './types.ts'
import { NOTE_WORDS } from './types.ts'

export type Sign = (msg: Buffer) => string
export type Verify = (id: string, msg: Buffer, sig: string) => boolean

const HEADER_MAX = 4 * 1024 * 1024
const WHOLE_MAX = 64 * 1024 * 1024
const CHUNK = 1024 * 1024
const SKIP_DIRS = new Set(['.git', 'node_modules', '.next', '.vercel', '.turbo', '.DS_Store'])
const RANK: Record<Role, number> = { work: 3, read: 2, media: 1 }

export function words(text: string): number {
  const t = text.trim()
  return t === '' ? 0 : t.split(/\s+/).length
}

/** Why a path may not appear in a package, or null when it may. */
export function checkPath(p: unknown): string | null {
  if (typeof p !== 'string' || p.length === 0 || p.length > 1024) return 'not a usable path'
  if (p.includes('\0') || p.includes('\\')) return 'has a character paths may not have'
  if (p.startsWith('/') || isAbsolute(p)) return 'is absolute'
  const parts = p.split('/')
  for (const part of parts) {
    if (part === '' || part === '.' || part === '..') return 'climbs out of its folder'
    // Folded, since the Mac's disk treats .GIT as .git. Trailing dots and
    // spaces are dropped too, so ".git." cannot stand in for it.
    const f = fold(part).replace(/[. ]+$/, '')
    if (f === '.git' || f === '.pass' || f === '' ) return 'is inside a folder no pass may write'
    if (f === '.claude') return 'is Claude settings, which stay with each person'
  }
  const name = fold(parts[parts.length - 1])
  if (CLAUDE_FILES.has(name)) return 'is Claude settings, which stay with each person'
  if (GIT_FILES.has(name)) return 'is git settings, which stay with each person'
  if (secretByName(p)) return 'is a key file'
  return null
}

// Files that steer Claude or run on open. Only the note speaks for the sender.
const CLAUDE_FILES = new Set(['claude.md', 'claude.local.md', 'agents.md', '.mcp.json', '.claude.json'])
const GIT_FILES = new Set(['.gitmodules', '.gitattributes'])

/** Ids that name folders on disk: never anything else. */
export const ID = /^[a-z0-9]{6,32}$/
export const NOTE_BYTES = 8_000
export const DIRECTION_CHARS = 200
export const PASS_BYTES = 4 * 1024 * 1024 * 1024

function fold(p: string): string {
  return p.normalize('NFC').toLowerCase()
}

/** Throws on anything a reader must not trust. */
export function checkManifest(m: Manifest): void {
  const bad = (why: string): never => {
    throw new Error(`Refused: ${why}`)
  }
  if (!m || m.v !== 1) bad('not a version 1 pass')
  if (typeof m.id !== 'string' || !ID.test(m.id)) bad('a bad id')
  if (m.parent != null && (typeof m.parent !== 'string' || !ID.test(m.parent))) bad('a bad parent id')
  if (m.kind !== 'pass' && m.kind !== 'return') bad('a bad kind')
  if (m.mode !== 'review' && m.mode !== 'make') bad('a bad mode')
  if (typeof m.note !== 'string' || words(m.note) > NOTE_WORDS || Buffer.byteLength(m.note) > NOTE_BYTES) bad(`a note over ${NOTE_WORDS} words`)
  if (typeof m.direction !== 'string' || m.direction.includes('\n') || m.direction.length > DIRECTION_CHARS) bad('a bad direction')
  if (!Array.isArray(m.files) || !Array.isArray(m.removed) || !Array.isArray(m.keys)) bad('a bad file list')
  const seen = new Set<string>()
  const all: string[] = []
  let total = 0
  for (const e of m.files) {
    total += Number.isSafeInteger(e?.size) ? e.size : 0
    if (total > PASS_BYTES) bad('more than 4 GB')
    const why = checkPath(e?.path)
    if (why) bad(`${JSON.stringify(String(e?.path)).slice(0, 80)} ${why}`)
    if (!(e.role in RANK)) bad(`${e.path} has a bad role`)
    if (!Number.isSafeInteger(e.size) || e.size < 0) bad(`${e.path} has a bad size`)
    if (!/^[0-9a-f]{64}$/.test(e.sha256) || !/^[0-9a-f]{40}$/.test(e.blob)) bad(`${e.path} has a bad hash`)
    const k = fold(e.path)
    if (seen.has(k)) bad(`${e.path} appears twice`)
    seen.add(k)
    all.push(k)
  }
  for (const r of m.removed) {
    const why = checkPath(r)
    if (why) bad(`removed ${JSON.stringify(String(r)).slice(0, 80)} ${why}`)
    if (seen.has(fold(r))) bad(`${r} is both sent and removed`)
  }
  // A file may not also be a folder of another file.
  for (const k of all) {
    const parts = k.split('/')
    for (let i = 1; i < parts.length; i++) {
      if (seen.has(parts.slice(0, i).join('/'))) bad(`${k} sits under a file`)
    }
  }
}

export type Wanted = { path: string; role: Role }

/** Expands folders, keeps everything inside `root`, and says what it left out. */
export async function collect(root: string, wanted: Wanted[]): Promise<{ files: Wanted[]; leftOut: Left[] }> {
  const base = await realpath(root)
  const found = new Map<string, Wanted>()
  const leftOut: Left[] = []
  const add = (path: string, role: Role) => {
    const why = checkPath(path)
    if (why) return void leftOut.push({ path, reason: why })
    const had = found.get(path)
    if (!had || RANK[role] > RANK[had.role]) found.set(path, { path, role })
  }
  const walk = async (rel: string, role: Role): Promise<void> => {
    const list = await readdir(join(base, rel), { withFileTypes: true })
    list.sort((a, b) => (a.name < b.name ? -1 : 1))
    for (const d of list) {
      if (SKIP_DIRS.has(d.name)) continue
      const p = rel ? `${rel}/${d.name}` : d.name
      if (d.isSymbolicLink()) leftOut.push({ path: p, reason: 'a link, not followed' })
      else if (d.isDirectory()) await walk(p, role)
      else if (d.isFile()) {
        const key = secretByName(p)
        if (key) leftOut.push({ path: p, reason: key })
        else add(p, role)
      }
    }
  }
  for (const w of wanted) {
    const abs = isAbsolute(w.path) ? w.path : join(base, w.path)
    let rel = relative(base, normalize(abs)).split(sep).join('/')
    if (rel === '') rel = '.'
    if (rel.startsWith('..') || isAbsolute(rel)) {
      leftOut.push({ path: w.path, reason: 'outside the project' })
      continue
    }
    const key = rel === '.' ? null : secretByName(rel)
    if (key) {
      leftOut.push({ path: rel, reason: key })
      continue
    }
    let st
    try {
      st = await lstat(join(base, rel))
    } catch {
      leftOut.push({ path: rel, reason: 'not found' })
      continue
    }
    const real = await realpath(join(base, rel)).catch(() => '')
    if (st.isSymbolicLink() || (real !== base && !real.startsWith(base + sep))) {
      leftOut.push({ path: rel, reason: 'a link, not followed' })
    } else if (st.isDirectory()) await walk(rel === '.' ? '' : rel, w.role)
    else if (st.isFile()) add(rel, w.role)
    else leftOut.push({ path: rel, reason: 'not a file' })
  }
  const files = [...found.values()].sort((a, b) => (a.path < b.path ? -1 : 1))
  return { files, leftOut }
}

export function blobHeader(size: number): Buffer {
  return Buffer.from(`blob ${size}\0`)
}

/** Packs `files` from `root` into `out`. Files that hold keys are left out and
 *  reported. A file that changes while it is read fails the pack. */
export async function pack(
  root: string,
  head: Omit<Manifest, 'v' | 'files'>,
  files: Wanted[],
  out: string,
  sign: Sign,
): Promise<{ manifest: Manifest; leftOut: Left[] }> {
  if (words(head.note) > NOTE_WORDS || Buffer.byteLength(head.note) > NOTE_BYTES) throw new Error(`The note is ${words(head.note)} words; the most is ${NOTE_WORDS}.`)
  if (head.direction.includes('\n') || head.direction.length > DIRECTION_CHARS) throw new Error(`The direction must be one line of at most ${DIRECTION_CHARS} characters.`)
  const base = await realpath(root)
  const leftOut: Left[] = []
  const entries: Entry[] = []
  const bodyPath = `${out}.body`
  await mkdir(dirname(out), { recursive: true })
  const body = await open(bodyPath, 'w')
  try {
    for (const f of files) {
      const why = checkPath(f.path)
      if (why) {
        leftOut.push({ path: f.path, reason: why })
        continue
      }
      const abs = join(base, f.path)
      const real = await realpath(abs).catch(() => '')
      const isLink = await lstat(abs).then(st => st.isSymbolicLink(), () => true)
      if (isLink || !real.startsWith(base + sep) || secretByName(real)) {
        leftOut.push({ path: f.path, reason: 'a link, not followed' })
        continue
      }
      const fh = await open(abs, 'r')
      try {
        const st = await fh.stat()
        if (!st.isFile()) {
          leftOut.push({ path: f.path, reason: 'not a file' })
          continue
        }
        const sha = createHash('sha256')
        const git = createHash('sha1').update(blobHeader(st.size))
        if (st.size <= WHOLE_MAX) {
          const buf = await readAll(fh, st.size)
          const key = findSecret(f.path, buf)
          if (key) {
            leftOut.push({ path: f.path, reason: key })
            continue
          }
          sha.update(buf)
          git.update(buf)
          await body.write(buf)
        } else {
          const buf = Buffer.alloc(CHUNK)
          let pos = 0
          while (pos < st.size) {
            const { bytesRead } = await fh.read(buf, 0, Math.min(CHUNK, st.size - pos), pos)
            if (bytesRead === 0) throw new Error(`${f.path} changed while it was packed. Try again.`)
            const part = buf.subarray(0, bytesRead)
            if (pos === 0 && !isBinary(part)) throw new Error(`${f.path} is too large a text file to check for keys.`)
            sha.update(part)
            git.update(part)
            await body.write(part)
            pos += bytesRead
          }
        }
        const now = await fh.stat()
        if (now.size !== st.size || now.mtimeMs !== st.mtimeMs) throw new Error(`${f.path} changed while it was packed. Try again.`)
        entries.push({ path: f.path, role: f.role, size: st.size, sha256: sha.digest('hex'), blob: git.digest('hex') })
      } finally {
        await fh.close()
      }
    }
  } finally {
    await body.close()
  }
  const manifest: Manifest = { v: 1, ...head, files: entries }
  checkManifest(manifest)
  const m = JSON.stringify(manifest)
  const line = JSON.stringify({ v: 1, m, sig: sign(Buffer.from(m)) }) + '\n'
  const tmp = `${out}.tmp`
  const w = await open(tmp, 'w')
  try {
    await w.write(line)
    const r = await open(bodyPath, 'r')
    try {
      const buf = Buffer.alloc(CHUNK)
      for (;;) {
        const { bytesRead } = await r.read(buf, 0, CHUNK, null)
        if (bytesRead === 0) break
        await w.write(buf.subarray(0, bytesRead))
      }
    } finally {
      await r.close()
    }
    await w.sync()
  } finally {
    await w.close()
  }
  await rm(bodyPath, { force: true })
  await rename(tmp, out)
  return { manifest, leftOut }
}

async function readAll(fh: FileHandle, size: number): Promise<Buffer> {
  const buf = Buffer.alloc(size)
  let pos = 0
  while (pos < size) {
    const { bytesRead } = await fh.read(buf, pos, size - pos, pos)
    if (bytesRead === 0) throw new Error('A file got shorter while it was packed. Try again.')
    pos += bytesRead
  }
  return buf
}

export type Header = { manifest: Manifest; line: Buffer; bodyStart: number }

/** Reads and checks the signed first line. Throws unless the signature holds. */
export async function readHeader(file: string, verify: Verify): Promise<Header> {
  const fh = await open(file, 'r')
  try {
    const buf = Buffer.alloc(Math.min(HEADER_MAX, (await fh.stat()).size))
    await fh.read(buf, 0, buf.length, 0)
    return parseHeader(buf, verify)
  } finally {
    await fh.close()
  }
}

export function parseHeader(buf: Buffer, verify: Verify): Header {
  const nl = buf.indexOf(10)
  if (nl < 0) throw new Error('Refused: no header')
  const line = buf.subarray(0, nl + 1)
  let outer: { v?: number; m?: unknown; sig?: unknown }
  try {
    outer = JSON.parse(line.toString('utf8'))
  } catch {
    throw new Error('Refused: the header is not readable')
  }
  if (outer.v !== 1 || typeof outer.m !== 'string' || typeof outer.sig !== 'string') throw new Error('Refused: a bad header')
  let manifest: Manifest
  try {
    manifest = JSON.parse(outer.m)
  } catch {
    throw new Error('Refused: the manifest is not readable')
  }
  if (typeof manifest?.from?.id !== 'string' || !verify(manifest.from.id, Buffer.from(outer.m), outer.sig)) {
    throw new Error('Refused: the signature does not match the sender')
  }
  checkManifest(manifest)
  return { manifest, line: Buffer.from(line), bodyStart: nl + 1 }
}

/** Checks a whole package. With `into`, also writes its files there: into a
 *  fresh folder first, renamed to `into` only once everything has passed. */
export async function unpack(file: string, into: string | null, verify: Verify): Promise<Manifest> {
  const { manifest, bodyStart } = await readHeader(file, verify)
  const size = (await stat(file)).size
  const total = manifest.files.reduce((n, e) => n + e.size, 0)
  if (bodyStart + total !== size) throw new Error('Refused: the package is not the size its manifest says')
  let tmp: string | null = null
  if (into) {
    if (await exists(into)) throw new Error(`${into} already exists`)
    await mkdir(dirname(into), { recursive: true })
    tmp = `${into}.unpacking-${process.pid}-${Date.now()}`
    await mkdir(tmp)
  }
  const fh = await open(file, 'r')
  try {
    let pos = bodyStart
    const buf = Buffer.alloc(CHUNK)
    for (const e of manifest.files) {
      const sha = createHash('sha256')
      let w: FileHandle | null = null
      if (tmp) {
        await mkdir(dirname(join(tmp, e.path)), { recursive: true })
        w = await open(join(tmp, e.path), 'wx')
      }
      try {
        let left = e.size
        while (left > 0) {
          const { bytesRead } = await fh.read(buf, 0, Math.min(CHUNK, left), pos)
          if (bytesRead === 0) throw new Error('Refused: the package ends early')
          const part = buf.subarray(0, bytesRead)
          sha.update(part)
          if (w) await w.write(part)
          pos += bytesRead
          left -= bytesRead
        }
      } finally {
        await w?.close()
      }
      if (sha.digest('hex') !== e.sha256) throw new Error(`Refused: ${e.path} does not match its hash`)
    }
    if (tmp && into) await rename(tmp, into)
    tmp = null
    return manifest
  } finally {
    await fh.close()
    if (tmp) await rm(tmp, { recursive: true, force: true })
  }
}

/** The numbers a card shows. Tokens are what the note costs to read, plus the
 *  pages if every one were opened: words times 1.35, text bytes over 4. */
export function summarize(m: Manifest): Summary {
  const by = (r: Role) => m.files.filter(f => f.role === r)
  const pageBytes = by('read').reduce((n, f) => n + f.size, 0)
  return {
    files: by('work').length,
    pages: by('read').length,
    media: by('media').length,
    bytes: m.files.reduce((n, f) => n + f.size, 0),
    tokens: Math.round(words(m.note) * 1.35 + pageBytes / 4),
  }
}

export async function exists(p: string): Promise<boolean> {
  return lstat(p).then(
    () => true,
    () => false,
  )
}
