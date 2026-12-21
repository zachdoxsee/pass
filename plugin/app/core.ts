// What each button and tool call does. Every function here answers in a line
// or two a person can read, and does all the work in code so the model never
// has to look at files to make or open a pass.

import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { copyFile, cp, lstat, mkdir, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { accounts } from './accounts.ts'
import { idOf, newSecret, signer, verify } from './keys.ts'
import { cleanCode, CODE_MINUTES, newCode, pairJoin } from './net.ts'
import { collect, exists, pack, summarize, unpack } from './pack.ts'
import type { Wanted } from './pack.ts'
import { addWorktree, author, changedSince, commitBranch, findClone, git, gitTop, repoOf } from './repo.ts'
import { newId, store, writeJson } from './store.ts'
import type { Store } from './store.ts'
import type { Left, Manifest, PassRecord, PassState, Role } from './types.ts'
import { WARN_BYTES, WARN_TOKENS } from './types.ts'

export type Reply = { ok: true; text: string; [k: string]: unknown }

const ok = (text: string, more: Record<string, unknown> = {}): Reply => ({ ok: true, text, ...more })

export function mb(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`
  return `${(bytes / 1024 / 1024).toFixed(bytes < 10 * 1024 * 1024 ? 1 : 0)} MB`
}

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`
}

export function slug(text: string): string {
  const s = text
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9 ]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(w => !['the', 'a', 'an', 'and', 'of', 'for', 'to', 'on', 'in'].includes(w))
    .slice(0, 4)
    .join('-')
  return s || 'pass'
}

function leftLine(left: Left[]): string {
  if (left.length === 0) return ''
  const shown = left.slice(0, 4).map(l => `${l.path} (${l.reason})`)
  return ` Left out: ${shown.join(', ')}${left.length > 4 ? `, and ${left.length - 4} more` : ''}.`
}

function sizeLine(r: PassRecord): string {
  const s = r.summary
  const total = s.files + s.pages + s.media
  const parts = [`${s.files} to work on`]
  if (s.pages) parts.push(`${s.pages} to read`)
  if (s.media) parts.push(`${s.media} media`)
  return `${plural(total, 'file')} (${parts.join(', ')}), ${mb(s.bytes)}`
}

async function me(s: Store) {
  const d = await s.device()
  if (!d) throw new Error('Pass is not set up on this Mac yet. Type /pass name <your name>.')
  return d
}

async function passesDir(s: Store): Promise<string> {
  const c = (await s.config()) as { passesDir?: string }
  return c.passesDir ?? join(homedir(), 'Passes')
}

async function freeDir(parent: string, name: string): Promise<string> {
  for (let n = 1; ; n++) {
    const d = join(parent, n === 1 ? name : `${name}-${n}`)
    if (!(await exists(d))) return d
  }
}

async function sha256Of(file: string): Promise<string | null> {
  try {
    if (!(await lstat(file)).isFile()) return null
  } catch {
    return null
  }
  const h = createHash('sha256')
  for await (const chunk of createReadStream(file)) h.update(chunk as Buffer)
  return h.digest('hex')
}

/** Refuses to write through a link someone planted in the folder. */
async function safeTarget(root: string, rel: string): Promise<string> {
  let at = root
  for (const part of rel.split('/')) {
    at = join(at, part)
    try {
      if ((await lstat(at)).isSymbolicLink()) throw new Error(`Refused: ${rel} would be written through a link.`)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') break
      throw e
    }
  }
  return join(root, rel)
}

// Setting up and pairing.

export async function setup(home: string, input: { name: string }): Promise<Reply> {
  const s = store(home)
  const name = String(input.name ?? '').trim().slice(0, 40)
  if (!name) throw new Error('Give a name people will know you by.')
  const d = await s.device()
  if (d) {
    await s.setDevice({ ...d, name })
    return ok(`You are ${name} on this Mac.`)
  }
  const secret = newSecret()
  await s.setDevice({ secret, id: idOf(secret), name })
  return ok(`Pass is set up. You are ${name} on this Mac.`)
}

/** `account` is the Claude account the command came from: the person's
 *  passes will show there. */
export async function pair(home: string, _input: unknown = {}, account: string | null = null): Promise<Reply> {
  const s = store(home)
  await me(s)
  const code = newCode()
  await writeJson(s.paths.pair, { code, until: Date.now() + CODE_MINUTES * 60_000, ...(account ? { account } : {}) })
  const shown = `${code.slice(0, 5)}-${code.slice(5)}`
  return ok(`Your code is ${shown}. Give it to the other person; they type /pass join ${shown}. It works once, for ${CODE_MINUTES} minutes.`, { code: shown })
}

export async function join_(home: string, input: { code: string }, account: string | null = null): Promise<Reply> {
  const s = store(home)
  const d = await me(s)
  const code = cleanCode(String(input.code ?? ''))
  if (code.length !== 10) throw new Error('A code has 10 letters and numbers, like ab3de-fg7hk.')
  const them = await pairJoin(d, code)
  const c = await s.addContact(them, account)
  return ok(`Paired with ${c.name}.${shownIn(c, account)} Say "pass this to ${c.name}" in any session.`)
}

function shownIn(c: { name: string; accounts?: string[] }, account: string | null): string {
  if (!account || !c.accounts) return ''
  return ` Their passes show in ${c.accounts.join(' and ')}.`
}

/** /pass here <name>: their passes show in this account too. */
export async function here(home: string, input: { name: string }, account: string | null = null): Promise<Reply> {
  const s = store(home)
  if (!account) throw new Error('Type it in a session of the Claude account where they should show.')
  const c = await s.showIn(String(input.name ?? ''), account)
  if (!c) throw new Error(`No one called ${input.name}.`)
  return ok(`${c.name}'s passes show in ${c.accounts ? c.accounts.join(' and ') : 'every account'}.`)
}

// Making a pass.

export type PrepareInput = {
  to: string
  direction: string
  note: string
  mode?: 'review' | 'make'
  /** Paths inside root, files or folders, with what each is for. */
  files: Wanted[]
  root: string
  keys?: string[]
  spendLimitUsd?: number
  /** Replaces this draft instead of making a new one. */
  id?: string
}

export async function prepare(home: string, input: PrepareInput, account: string | null = null): Promise<Reply> {
  const s = store(home)
  const d = await me(s)
  const want = String(input.to ?? '').trim()
  // Another of this Mac's Claude accounts: the pass stays on the Mac.
  const mine = (await accounts()).map(a => a.name)
  const toAccount = mine.find(n => n.toLowerCase() === want.toLowerCase())
  if (toAccount && toAccount === account) throw new Error(`This session is in ${account} already. Pass to another account or a person.`)
  if (toAccount && !account) throw new Error(`To pass to ${toAccount}, ask from a session in another of your Claude accounts.`)
  const to = toAccount ? { name: toAccount, id: d.id } : await s.contact(want)
  if (!to) {
    const names = [...(await s.contacts()).map(c => c.name), ...mine.filter(n => n !== account).map(n => `your ${n} account`)]
    throw new Error(names.length ? `No one called ${input.to}. You can pass to ${names.join(', ')}.` : `You have not paired with anyone yet. Type /pass pair.`)
  }
  const direction = String(input.direction ?? '').trim().replace(/\s+/g, ' ')
  if (!direction) throw new Error('Say in one line what you want them to do.')
  if (!Array.isArray(input.files) || input.files.length === 0) throw new Error('Name at least one file or folder.')
  for (const f of input.files) if (!['read', 'work', 'media'].includes(f.role)) throw new Error(`${f.path}: the role is read, work or media.`)
  if (input.id) {
    const old = await s.pass(input.id)
    if (!old || old.dir !== 'out' || old.state !== 'draft') throw new Error('Only a draft can be changed.')
  }
  const id = input.id ?? newId()
  const { files, leftOut } = await collect(input.root, input.files)
  if (files.length === 0) throw new Error(`Nothing to pass.${leftLine(leftOut)}`)
  const repo = await repoOf(input.root).catch(() => null)
  const tmp = join(s.paths.tmp, `${id}.${process.pid}.pass`)
  await mkdir(s.paths.tmp, { recursive: true })
  const made = await pack(
    input.root,
    {
      id,
      kind: 'pass',
      from: { name: toAccount ? account! : d.name, id: d.id },
      to: { name: to.name, id: to.id },
      created: new Date().toISOString(),
      direction,
      mode: input.mode === 'make' ? 'make' : 'review',
      ...(input.spendLimitUsd ? { spendLimitUsd: input.spendLimitUsd } : {}),
      keys: (input.keys ?? []).map(String).slice(0, 20),
      ...(repo ? { repo: { remote: repo.remote, head: repo.head, ...(repo.shared ? { shared: repo.shared } : {}) } } : {}),
      note: String(input.note ?? ''),
      removed: [],
    },
    files,
    tmp,
    signer(d.secret),
  ).catch(async e => {
    await rm(tmp, { force: true })
    throw e
  })
  await mkdir(s.dir(id), { recursive: true })
  await copyFile(tmp, s.pkg(id))
  await rm(tmp, { force: true })
  await s.saveManifest(made.manifest)
  const now = new Date().toISOString()
  const rec: PassRecord = {
    id,
    kind: 'pass',
    dir: 'out',
    state: 'draft',
    peer: { name: to.name, id: to.id },
    direction,
    mode: made.manifest.mode,
    created: now,
    updated: now,
    root: repo?.top ?? input.root,
    leftOut: [...leftOut, ...made.leftOut],
    ...(account ? { shows: [account] } : {}),
    ...(toAccount ? { local: true } : {}),
    summary: summarize(made.manifest),
  }
  await s.save(rec)
  const warn =
    rec.summary.bytes > WARN_BYTES ? ` It is large (${mb(rec.summary.bytes)}).` : rec.summary.tokens > WARN_TOKENS ? ` Reading it all costs about ${rec.summary.tokens} tokens.` : ''
  return ok(`Draft for ${to.name} is on the card: ${sizeLine(rec)}.${leftLine(rec.leftOut)}${warn} Nothing goes until you press Send on the card or type /pass send.`, { id })
}

/** Moves a pass from one state to the next under its lock, so a double
 *  press or a press in two sessions does the work once. Returns the record
 *  as it was, or throws with why it could not move. */
async function claim(s: Store, id: string, ok: (r: PassRecord) => string | null, next: (r: PassRecord) => Partial<PassRecord> & { state: PassState }): Promise<PassRecord> {
  let before: PassRecord | null = null
  let why = 'No such pass.'
  await s.update(id, r => {
    const no = ok(r)
    if (no) {
      why = no
      return null
    }
    before = r
    return { ...r, ...next(r), updated: new Date().toISOString() }
  })
  if (!before) throw new Error(why)
  return before
}

// Buttons on the sender's card.

export async function send(home: string, input: { id: string }): Promise<Reply> {
  const s = store(home)
  const r = await claim(
    s,
    input.id,
    x => (x.dir !== 'out' ? 'No such pass.' : x.state !== 'draft' ? `It is already ${x.state}.` : null),
    () => ({ state: 'queued', problem: undefined }),
  )
  if (r.local) {
    return deliverLocal(s, r).catch(async e => {
      await s.update(r.id, x => (x.state === 'queued' ? { ...x, state: 'draft', problem: (e as Error).message } : null))
      throw e
    })
  }
  await s.enqueue({ kind: 'pkg', pass: r.id, to: r.peer.id })
  return ok(`Sending to ${r.peer.name}. If their Mac is asleep it goes when it wakes.`)
}

/** A pass between two accounts on this Mac: the other side's card is made
 *  here and now, with nothing sent anywhere. Both sides live in one home, so
 *  each has its own record, and `twin` links them. */
async function deliverLocal(s: Store, out: PassRecord): Promise<Reply> {
  const back = (problem: string) => s.update(out.id, x => ({ ...x, state: 'draft', problem }))
  // A return answers the receiving side's record; its twin is the original.
  const answered = out.kind === 'return' && out.parent ? await s.pass(out.parent) : null
  const original = answered?.twin ? await s.pass(answered.twin) : null
  if (out.kind === 'return') {
    if (!answered || !original) {
      await back('The pass this answers is gone.')
      throw new Error('The pass this answers is gone.')
    }
    if (original.state === 'closed') {
      await back(`${answered.peer.name} closed this pass, so it cannot be sent back.`)
      throw new Error(`${answered.peer.name} closed this pass, so it cannot be sent back.`)
    }
  }
  const m = (await s.manifest(out.id))!
  const id = newId()
  await mkdir(s.dir(id), { recursive: true })
  await copyFile(s.pkg(out.id), s.pkg(id))
  await s.saveManifest(m, id)
  const now = new Date().toISOString()
  const from = out.shows?.[0] ?? m.from.name
  await s.save({
    id,
    kind: out.kind,
    dir: 'in',
    state: 'delivered',
    peer: { name: from, id: out.peer.id },
    direction: out.direction,
    mode: out.mode,
    created: out.created,
    updated: now,
    ...(original ? { parent: original.id } : {}),
    leftOut: [],
    shows: original ? original.shows ?? [] : [out.peer.name],
    local: true,
    twin: out.id,
    summary: out.summary,
  })
  await s.update(out.id, x => ({ ...x, state: 'delivered', twin: id }))
  if (answered) await s.update(answered.id, x => ({ ...x, state: 'returned' }))
  if (original) await s.update(original.id, x => ({ ...x, state: 'returned' }))
  return ok(`${out.kind === 'return' ? 'Sent back to' : 'Passed to'} ${out.peer.name}. It is waiting there now.`)
}

/** Tells the other side a pass is closed: over the network, or here for a pass between accounts. */
async function tellClosed(s: Store, r: PassRecord): Promise<void> {
  if (!r.local) return s.enqueue({ kind: 'close', pass: r.id, to: r.peer.id })
  if (r.twin) await s.update(r.twin, x => (x.state === 'closed' ? null : { ...x, state: 'closed', closedBy: 'them' }))
}

export async function discard(home: string, input: { id: string }): Promise<Reply> {
  const s = store(home)
  const r = await s.pass(input.id)
  if (!r || r.dir !== 'out' || r.state !== 'draft') throw new Error('Only a draft can be discarded.')
  await s.drop(r.id)
  return ok('Discarded.')
}

/** The sender ends a pass: the other side keeps what they have, but can no longer send it back. */
export async function end(home: string, input: { id: string }): Promise<Reply> {
  const s = store(home)
  const now = await s.pass(input.id)
  if (!now || now.kind !== 'pass') throw new Error('No such pass.')
  if (now.state === 'closed') return ok('It is already closed.')
  if (now.dir === 'out' && now.state === 'draft') return discard(home, input)
  const r = await claim(s, now.id, x => (x.state === 'closed' ? 'It is already closed.' : x.state === 'opening' ? 'It is being opened. Try again in a moment.' : null), () => ({ state: 'closed', closedBy: 'me' }))
  // A queued pass is taken back: the background program checks the state
  // before it sends, so one already on its way is told it is closed too.
  if (r.state === 'queued') await s.sent(`pkg-${r.id}`)
  await tellClosed(s, r)
  return ok(r.dir === 'out' ? `Closed. ${r.peer.name} keeps their copy but cannot send it back.` : `Closed. ${r.peer.name} will see that you are done with it.`)
}

// Buttons on the receiver's card.

export function opening(m: Manifest, folder: string): string {
  const lines = [
    `${m.from.name} passed you this: ${m.direction}`,
    m.mode === 'make' ? 'Mode: make it. Change what you need to.' : 'Mode: review. Suggest and improve; keep their intent.',
  ]
  if (m.keys.length) lines.push(`It needs your own keys for: ${m.keys.join(', ')}. Pass never carries keys.`)
  if (m.spendLimitUsd) lines.push(`Spend at most $${m.spendLimitUsd} on paid services.`)
  lines.push(`The files are in ${folder}.`, '', m.note.trim(), '', 'When you are done, press "Close and send back" above the prompt.')
  return lines.join('\n')
}

async function linkOwn(clone: string, folder: string, dirs: string[]): Promise<string[]> {
  const linked: string[] = []
  for (const d of ['', ...dirs]) {
    let names: string[] = []
    try {
      names = await readdir(join(clone, d))
    } catch {
      continue
    }
    for (const n of names) {
      if (!(n === 'node_modules' || n === '.env' || n.startsWith('.env.'))) continue
      const rel = d ? `${d}/${n}` : n
      const at = join(folder, rel)
      if (await exists(at).then(e => e || lstat(at).then(() => true, () => false))) continue
      await mkdir(dirname(at), { recursive: true })
      await symlink(join(clone, rel), at)
      linked.push(rel)
    }
  }
  return linked
}

export async function accept(home: string, input: { id: string }): Promise<Reply> {
  const s = store(home)
  const r = await claim(
    s,
    input.id,
    x => (x.dir !== 'in' ? 'No such pass.' : x.state === 'closed' ? `${x.peer.name} closed it.` : x.state !== 'delivered' ? `It is already ${x.state}.` : null),
    () => ({ state: 'opening' }),
  )
  try {
    return await (r.kind === 'return' ? acceptReturn(s, r) : acceptPass(s, r))
  } catch (e) {
    await s.update(r.id, x => (x.state === 'opening' ? { ...x, state: 'delivered' } : null))
    throw e
  }
}

async function acceptPass(s: Store, r: PassRecord): Promise<Reply> {
  const m = (await s.manifest(r.id))!
  const parent = await passesDir(s)
  await mkdir(parent, { recursive: true })
  const folder = await freeDir(parent, `${slug(m.from.name)}-${slug(m.direction)}`)
  let clone: string | null = null
  let base: string | undefined
  let linked: string[] = []
  if (m.repo) {
    clone = await findClone(m.repo.remote, (await s.config()).repos)
    base = m.repo.shared ?? m.repo.head
    if (clone && !(await addWorktree(clone, base, `pass/${r.id}`, folder).catch(() => false))) clone = null
  }
  if (clone) {
    const tmp = join(s.paths.tmp, `${r.id}.open`)
    await rm(tmp, { recursive: true, force: true })
    try {
      await unpack(s.pkg(r.id), tmp, verify)
      for (const f of m.files) {
        const to = await safeTarget(folder, f.path)
        await mkdir(dirname(to), { recursive: true })
        await rm(to, { force: true })
        await copyFile(join(tmp, f.path), to)
      }
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
    const dirs = [...new Set(m.files.map(f => f.path.split('/').slice(0, -1).join('/')).filter(Boolean))]
    linked = await linkOwn(clone, folder, dirs)
    await s.remember(clone)
  } else {
    await unpack(s.pkg(r.id), folder, verify)
    base = undefined
  }
  const note = join(s.dir(r.id), 'opening.md')
  const text = opening(m, folder)
  await writeFile(note, text)
  await s.update(r.id, x => ({ ...x, state: 'accepted', folder, ...(clone ? { clone, base, linked } : {}) }))
  const own = linked.length ? `, with your own ${[...new Set(linked.map(l => (l.endsWith('node_modules') ? 'node_modules' : '.env files')))].join(' and ')} linked in` : ''
  const where = clone ? `a worktree of your clone on branch pass/${r.id}${own}` : 'a folder of its own'
  return ok(`Opened in ${folder}, ${where}.`, {
    folder,
    note,
    message: text,
    link: `claude://code/new?folder=${encodeURIComponent(folder)}&q=${encodeURIComponent(text)}`,
    terminal: `cd ${JSON.stringify(folder)} && claude "$(cat ${JSON.stringify(note)})"`,
  })
}

async function acceptReturn(s: Store, r: PassRecord): Promise<Reply> {
  const m = (await s.manifest(r.id))!
  const parentId = r.parent ?? m.parent
  const parent = parentId ? await s.pass(parentId) : null
  if (!parent) throw new Error('The pass this answers is gone from this Mac.')
  const original = (await s.manifest(parent.id))!
  const root = parent.root!
  const repo = await gitTop(root).catch(() => null)
  const tmp = join(s.paths.tmp, `${r.id}.land.${process.pid}`)
  await rm(tmp, { recursive: true, force: true })
  await mkdir(tmp, { recursive: true })
  try {
    await unpack(s.pkg(r.id), join(tmp, 'back'), verify)
    let landed: string
    let text: string
    // In a git repo the return always lands on a branch, so nothing appears
    // among the sender's own files. It starts at the commit they passed from,
    // or their current one when that commit is gone or was never recorded.
    const recorded = original.repo?.head
    const base = repo && recorded && (await git(repo.top, ['cat-file', '-e', `${recorded}^{commit}`]).then(() => true, () => false)) ? recorded : repo?.head
    if (repo && base) {
      // The branch starts where the sender was: their commit plus the files they passed, then the changes.
      await unpack(s.pkg(parent.id), join(tmp, 'sent'), verify)
      const files = new Map<string, string>()
      // Only files passed to be worked on: pages and media were context, not changes.
      for (const f of original.files) if (f.role === 'work') files.set(f.path, join(tmp, 'sent', f.path))
      for (const f of m.files) files.set(f.path, join(tmp, 'back', f.path))
      for (const p of m.removed) files.delete(p)
      let branch = `pass/${parent.id}`
      for (let n = 2; await git(repo.top, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]).then(() => true, () => false); n++) branch = `pass/${parent.id}-${n}`
      await commitBranch({
        top: repo.top,
        base,
        branch,
        files,
        removed: m.removed,
        who: m.author,
        message: `${m.direction}\n\n${m.note.trim()}\n\nPassed back by ${m.from.name} through Pass.`,
      })
      landed = branch
      text = `Landed on branch ${branch}. Your files and staging are untouched. To see it: git diff HEAD...${branch}`
    } else {
      // Not a git repo (or one with no commit yet): a folder beside the work,
      // or in the Passes folder when the work sits in a repo.
      const home = repo ? await passesDir(s) : join(root, 'passes')
      const dest = await freeDir(home, `${slug(parent.direction)}-returned`)
      await mkdir(dirname(dest), { recursive: true })
      await rename(join(tmp, 'back'), dest).catch(async e => {
        if ((e as NodeJS.ErrnoException).code !== 'EXDEV') throw e
        await cp(join(tmp, 'back'), dest, { recursive: true, verbatimSymlinks: true })
      })
      const removed = m.removed.length ? `\n\nRemoved:\n${m.removed.map(p => `- ${p}`).join('\n')}\n` : '\n'
      await writeFile(join(dest, 'RETURN-NOTE.md'), `${m.from.name}: ${m.direction}\n\n${m.note.trim()}${removed}`)
      landed = dest
      text = `The changed files are in ${dest}, with their note. Your own files are untouched.`
    }
    await s.update(r.id, x => ({ ...x, state: 'accepted', landed }))
    await s.update(parent.id, x => ({ ...x, state: 'closed', closedBy: 'me', landed }))
    return ok(text, { landed })
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
}

export async function decline(home: string, input: { id: string }): Promise<Reply> {
  const s = store(home)
  const r = await claim(s, input.id, x => (x.dir !== 'in' || x.state !== 'delivered' ? 'Only a pass waiting for you can be declined.' : null), () => ({ state: 'declined' }))
  if (r.kind === 'pass') await tellClosed(s, r)
  return ok(`Declined. ${r.peer.name} will see it.`)
}

// Sending it back.

/** The pass whose folder holds `dir`, if any. */
export async function passFor(s: Store, dir: string): Promise<PassRecord | null> {
  const all = await s.passes()
  return all.find(r => r.dir === 'in' && r.kind === 'pass' && r.folder && (dir === r.folder || dir.startsWith(r.folder + '/'))) ?? null
}

export async function close(home: string, input: { id?: string; folder?: string; note: string; direction?: string }, account: string | null = null): Promise<Reply> {
  const s = store(home)
  const d = await me(s)
  const r = input.id ? await s.pass(input.id) : input.folder ? await passFor(s, input.folder) : null
  if (!r || r.dir !== 'in' || r.kind !== 'pass') throw new Error('This session is not working on a pass.')
  if (r.state === 'closed') throw new Error(`${r.peer.name} closed this pass, so it cannot be sent back. Your files stay in ${r.folder}.`)
  if (r.state === 'returned') throw new Error('It was already sent back.')
  if (r.state !== 'accepted' || !r.folder) throw new Error('Accept it first.')
  const m = (await s.manifest(r.id))!
  const folder = r.folder
  const roles = new Map<string, Role>(m.files.map(f => [f.path, f.role]))
  const changed: Wanted[] = []
  const removed: string[] = []
  for (const f of m.files) {
    const now = await sha256Of(join(folder, f.path))
    if (now === null) removed.push(f.path)
    else if (now !== f.sha256) changed.push({ path: f.path, role: f.role })
  }
  // New files: in a worktree, what git sees beyond the base; otherwise every file not in the pass.
  const linked = new Set(r.linked ?? [])
  let extra: string[] = []
  if (r.clone && r.base) {
    const c = await changedSince(folder, r.base)
    extra = c.changed.filter(p => !roles.has(p) && !linked.has(p))
    removed.push(...c.gone.filter(p => !roles.has(p)))
  } else {
    const all = await collect(folder, [{ path: '.', role: 'work' }])
    extra = all.files.map(f => f.path).filter(p => !roles.has(p))
  }
  const added = extra.filter(p => !linked.has(p) && ![...linked].some(l => p.startsWith(l + '/')))
  const wanted = [...changed, ...added.map(path => ({ path, role: 'work' as Role }))]
  const old = (await s.passes()).find(x => x.dir === 'out' && x.kind === 'return' && x.parent === r.id && ['draft', 'queued'].includes(x.state))
  if (old?.state === 'queued') throw new Error('It is already on its way back.')
  const draftId = old?.id ?? newId()
  const { files: picked, leftOut } = wanted.length ? await collect(folder, wanted) : { files: [], leftOut: [] }
  const tmp = join(s.paths.tmp, `${draftId}.${process.pid}.pass`)
  await mkdir(s.paths.tmp, { recursive: true })
  const made = await pack(
    folder,
    {
      id: draftId,
      kind: 'return',
      parent: r.id,
      from: { name: r.local ? (r.shows?.[0] ?? d.name) : d.name, id: d.id },
      to: r.peer,
      created: new Date().toISOString(),
      direction: (input.direction ?? '').trim().replace(/\s+/g, ' ') || `Back from ${r.local ? (r.shows?.[0] ?? d.name) : d.name}: ${m.direction}`,
      mode: m.mode,
      keys: [],
      ...(m.repo ? { repo: m.repo } : {}),
      ...(r.clone ? { author: await author(folder) } : {}),
      note: String(input.note ?? ''),
      removed: [...new Set(removed)].sort(),
    },
    picked,
    tmp,
    signer(d.secret),
  ).catch(async e => {
    await rm(tmp, { force: true })
    throw e
  })
  await mkdir(s.dir(draftId), { recursive: true })
  await copyFile(tmp, s.pkg(draftId))
  await rm(tmp, { force: true })
  await s.saveManifest(made.manifest)
  const now = new Date().toISOString()
  const addedCount = made.manifest.files.filter(f => !roles.has(f.path)).length
  const rec: PassRecord = {
    id: draftId,
    kind: 'return',
    dir: 'out',
    state: 'draft',
    peer: r.peer,
    direction: made.manifest.direction,
    mode: m.mode,
    created: now,
    updated: now,
    parent: r.id,
    leftOut: [...leftOut, ...made.leftOut],
    ...(r.local ? { local: true, shows: r.shows } : account ? { shows: [account] } : {}),
    summary: {
      ...summarize(made.manifest),
      changed: made.manifest.files.length - addedCount,
      added: addedCount,
      removed: made.manifest.removed.length,
    },
  }
  await s.save(rec)
  const counts = [`${rec.summary.changed} changed`, `${rec.summary.added} new`, `${rec.summary.removed} removed`].join(', ')
  return ok(`Return for ${r.peer.name} is on the card: ${counts}.${leftLine(rec.leftOut)} Nothing goes until you press Send back on the card or type /pass send.`, { id: draftId })
}

// Listing.

export async function list(home: string, _input: unknown = {}, account: string | null = null): Promise<Reply> {
  const s = store(home)
  const d = await s.device()
  if (!d) return ok('Pass is not set up. Type /pass name <your name>.')
  const contacts = (await s.contacts()).map(c => (c.accounts ? `${c.name} (shows in ${c.accounts.join(', ')})` : c.name))
  const others = (await accounts()).map(a => a.name).filter(n => n !== account)
  const open = (await s.passes()).filter(r => !['closed', 'declined'].includes(r.state) && !(r.kind === 'return' && r.state === 'accepted'))
  const lines = [`You are ${d.name}${account ? `, in ${account}` : ''}. Paired with: ${contacts.length ? contacts.join(', ') : 'no one yet (/pass pair)'}.`]
  if (account && others.length) lines.push(`You can also pass to your ${others.join(', ')} account${others.length > 1 ? 's' : ''}.`)
  for (const r of open.slice(0, 8)) {
    const who = r.dir === 'out' ? `to ${r.peer.name}` : `from ${r.peer.name}`
    lines.push(`${r.id} ${r.kind === 'return' ? 'return' : 'pass'} ${who}, ${r.state}: ${r.direction}${r.problem ? ` (${r.problem})` : ''}`)
  }
  if (open.length > 8) lines.push(`and ${open.length - 8} more.`)
  return ok(lines.join('\n'))
}
