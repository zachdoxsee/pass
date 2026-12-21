// Git, when the work is in a repository both people have. Everything here
// runs git with hooks off and never touches anyone's working files or index
// unless it is making a folder of its own.

import { execFile, spawn } from 'node:child_process'
import { createWriteStream } from 'node:fs'
import { readdir, realpath, rm, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { RepoRef } from './types.ts'

const run = promisify(execFile)
const QUIET = { GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' }

export async function git(cwd: string, args: string[], env: Record<string, string> = {}, input?: string): Promise<string> {
  const child = run('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd,
    env: { ...process.env, ...QUIET, ...env },
    maxBuffer: 64 * 1024 * 1024,
    timeout: 120_000,
  })
  if (input !== undefined) {
    child.child.stdin?.end(input)
  }
  const { stdout } = await child
  return stdout
}

async function tryGit(cwd: string, args: string[]): Promise<string | null> {
  try {
    return (await git(cwd, args)).trim()
  } catch {
    return null
  }
}

/** host/owner/repo, whatever form the remote URL takes. */
export function normalizeRemote(url: string): string {
  let u = url.trim().replace(/\.git$/, '').replace(/\/+$/, '')
  const scp = /^[\w.-]+@([\w.-]+):(.+)$/.exec(u)
  if (scp) u = `${scp[1]}/${scp[2]}`
  else u = u.replace(/^[a-z+]+:\/\//i, '').replace(/^[^@/]+@/, '')
  return u.replace(/:\d+\//, '/').toLowerCase()
}

export type RepoInfo = RepoRef & { top: string }

/** The repository holding `dir`, when there is one with a remote. */
export async function repoOf(dir: string): Promise<RepoInfo | null> {
  const top = await tryGit(dir, ['rev-parse', '--show-toplevel'])
  if (!top) return null
  const url = await tryGit(top, ['remote', 'get-url', 'origin'])
  const head = await tryGit(top, ['rev-parse', 'HEAD'])
  if (!url || !head) return null
  const shared =
    (await tryGit(top, ['merge-base', 'HEAD', '@{upstream}'])) ??
    (await tryGit(top, ['merge-base', 'HEAD', 'origin/HEAD'])) ??
    undefined
  return { top: await realpath(top), remote: normalizeRemote(url), head, shared }
}

/** The git repo holding `dir`, with or without a remote, and its HEAD if it has one. */
export async function gitTop(dir: string): Promise<{ top: string; head: string | null } | null> {
  const top = await tryGit(dir, ['rev-parse', '--show-toplevel'])
  if (!top) return null
  return { top: await realpath(top), head: await tryGit(top, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']) }
}

const SEARCH = ['Developer', 'Projects', 'Code', 'code', 'src', 'dev', 'GitHub', 'repos', 'Documents/GitHub']

/** A clone of `remote` on this Mac: the one remembered, else the first found
 *  two levels under the usual project folders. */
export async function findClone(remote: string, remembered: string[] = []): Promise<string | null> {
  for (const dir of remembered) {
    const info = await repoOf(dir).catch(() => null)
    if (info?.remote === remote) return info.top
  }
  const home = homedir()
  for (const base of SEARCH) {
    const root = join(home, base)
    const level1 = await listDirs(root)
    for (const a of level1) {
      if (await isClone(a, remote)) return a
      for (const b of await listDirs(a)) if (await isClone(b, remote)) return b
    }
  }
  return null
}

async function listDirs(dir: string): Promise<string[]> {
  try {
    const list = await readdir(dir, { withFileTypes: true })
    return list.filter(d => d.isDirectory() && !d.name.startsWith('.') && d.name !== 'node_modules').map(d => join(dir, d.name))
  } catch {
    return []
  }
}

async function isClone(dir: string, remote: string): Promise<boolean> {
  try {
    await stat(join(dir, '.git'))
  } catch {
    return false
  }
  const url = await tryGit(dir, ['remote', 'get-url', 'origin'])
  return url !== null && normalizeRemote(url) === remote
}

/** Which of `blobs` the clone already holds. */
export async function haveBlobs(clone: string, blobs: string[]): Promise<Set<string>> {
  if (blobs.length === 0) return new Set()
  const out = await git(clone, ['cat-file', '--batch-check=%(objectname) %(objecttype)'], {}, blobs.join('\n') + '\n')
  const have = new Set<string>()
  for (const line of out.split('\n')) {
    const [id, type] = line.split(' ')
    if (type === 'blob') have.add(id)
  }
  return have
}

/** Streams one blob's bytes into `file`. */
export function blobTo(clone: string, blob: string, file: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', ['cat-file', 'blob', blob], { cwd: clone, env: { ...process.env, ...QUIET } })
    const out = createWriteStream(file)
    child.stdout.pipe(out)
    child.on('error', reject)
    child.on('close', code => {
      out.on('finish', () => (code === 0 ? resolve() : reject(new Error(`git could not read ${blob}`))))
      out.end()
    })
  })
}

export async function hasCommit(clone: string, commit: string): Promise<boolean> {
  return (await tryGit(clone, ['cat-file', '-e', `${commit}^{commit}`])) !== null
}

/** A worktree of `clone` at `base` on a new branch, fetching once with the
 *  person's own git sign-in if the commit is not there yet. Null when the
 *  commit cannot be reached. */
export async function addWorktree(clone: string, base: string, branch: string, dir: string): Promise<boolean> {
  if (!(await hasCommit(clone, base))) {
    await tryGit(clone, ['fetch', '--quiet', 'origin'])
    if (!(await hasCommit(clone, base))) return false
  }
  await git(clone, ['worktree', 'add', '--quiet', '-b', branch, dir, base])
  return true
}

export async function author(dir: string): Promise<{ name: string; email: string } | undefined> {
  const name = await tryGit(dir, ['config', 'user.name'])
  const email = await tryGit(dir, ['config', 'user.email'])
  return name && email ? { name, email } : undefined
}

/** Makes branch `branch` at `base` plus the given changes, as one commit by
 *  `who`. Uses a private index, so the working files and the index are left
 *  exactly as they were. `files` maps path to a file holding the new bytes. */
export async function commitBranch(opts: {
  top: string
  base: string
  branch: string
  files: Map<string, string>
  removed: string[]
  who?: { name: string; email: string }
  message: string
}): Promise<string> {
  const gitDir = (await git(opts.top, ['rev-parse', '--absolute-git-dir'])).trim()
  const index = join(gitDir, `pass-index-${process.pid}-${Date.now()}`)
  const env: Record<string, string> = { GIT_INDEX_FILE: index }
  if (opts.who) {
    env.GIT_AUTHOR_NAME = opts.who.name
    env.GIT_AUTHOR_EMAIL = opts.who.email
  }
  try {
    await git(opts.top, ['read-tree', opts.base], env)
    // Keep each file's mode from the base (a runnable script stays runnable).
    const modes = new Map<string, string>()
    for (const line of (await git(opts.top, ['ls-tree', '-r', '-z', opts.base])).split('\0')) {
      const m = /^(\d+) blob [0-9a-f]+\t(.+)$/s.exec(line)
      if (m) modes.set(m[2], m[1])
    }
    for (const [path, file] of opts.files) {
      const blob = (await git(opts.top, ['hash-object', '-w', '--', file])).trim()
      await git(opts.top, ['update-index', '--add', '--cacheinfo', `${modes.get(path) ?? '100644'},${blob},${path}`], env)
    }
    for (const path of opts.removed) await git(opts.top, ['update-index', '--force-remove', '--', path], env)
    const tree = (await git(opts.top, ['write-tree'], env)).trim()
    const commit = (await git(opts.top, ['commit-tree', tree, '-p', opts.base, '-m', opts.message], env)).trim()
    await git(opts.top, ['update-ref', `refs/heads/${opts.branch}`, commit, ''])
    return commit
  } finally {
    await rm(index, { force: true })
  }
}

/** Paths that differ from `base` in a worktree: changed, added or gone. */
export async function changedSince(dir: string, base: string): Promise<{ changed: string[]; gone: string[] }> {
  const diff = await git(dir, ['diff', '--name-status', '--no-renames', '-z', base])
  const parts = diff.split('\0').filter(Boolean)
  const changed: string[] = []
  const gone: string[] = []
  for (let i = 0; i < parts.length; i += 2) {
    if (parts[i] === 'D') gone.push(parts[i + 1])
    else changed.push(parts[i + 1])
  }
  const untracked = (await git(dir, ['ls-files', '--others', '--exclude-standard', '-z'])).split('\0').filter(Boolean)
  return { changed: [...new Set([...changed, ...untracked])], gone }
}
