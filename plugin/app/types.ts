// The shapes every part of Pass agrees on.

export type Role = 'read' | 'work' | 'media'

/** One file in a pass. `blob` is the file's git object id, so a receiver
 *  whose clone already holds those bytes need not be sent them. */
export type Entry = { path: string; role: Role; size: number; sha256: string; blob: string }

export type Peer = { name: string; id: string }

/** Where the work lives in git, when it does. `remote` is normalised
 *  (host/owner/repo), `head` the sender's commit when packing, `shared` the
 *  newest commit of that history the remote also has. */
export type RepoRef = { remote: string; head: string; shared?: string }

export type Manifest = {
  v: 1
  id: string
  kind: 'pass' | 'return'
  parent?: string
  from: Peer
  to: Peer
  created: string
  direction: string
  mode: 'review' | 'make'
  spendLimitUsd?: number
  spentUsd?: number
  keys: string[]
  repo?: RepoRef
  /** The git author of a return, so the branch it becomes is theirs. */
  author?: { name: string; email: string }
  note: string
  files: Entry[]
  removed: string[]
}

export type Left = { path: string; reason: string }

/** `accounts`: the Claude accounts on this Mac (from Akimbo) where this
 *  person's passes show. Missing means every account. */
export type Contact = { name: string; id: string; pairedAt: string; accounts?: string[] }

export type PassState =
  | 'draft'
  | 'queued'
  | 'delivered'
  | 'opening' // Accept was pressed and the files are being laid out
  | 'accepted'
  | 'declined'
  | 'returned'
  | 'closed'

/** What one Mac knows about one pass, sent or received. */
export type PassRecord = {
  id: string
  kind: 'pass' | 'return'
  dir: 'out' | 'in'
  state: PassState
  peer: Peer
  direction: string
  mode: 'review' | 'make'
  created: string
  updated: string
  parent?: string
  /** Sender side: the folder the pass was made from. */
  root?: string
  /** Receiver side: the folder the work was opened in. */
  folder?: string
  /** Receiver side: the clone a worktree was made in. */
  clone?: string
  /** Receiver side: the commit the worktree started from. */
  base?: string
  /** Receiver side: the person's own .env and node_modules, linked in. */
  linked?: string[]
  /** Sender side, after a return is accepted: where it landed. */
  landed?: string
  leftOut: Left[]
  closedBy?: 'me' | 'them'
  /** Why it could not go, in words a person can act on. */
  problem?: string
  /** The Claude accounts on this Mac whose sessions show this card. Missing
   *  means every account (or, for a pass from a person, the accounts they
   *  were paired from). */
  shows?: string[]
  /** A pass between two accounts on this Mac: it never leaves it. `twin` is
   *  the other side's record. */
  local?: boolean
  twin?: string
  summary: Summary
}

export type Summary = {
  files: number
  pages: number
  media: number
  bytes: number
  tokens: number
  changed?: number
  added?: number
  removed?: number
}

export const NOTE_WORDS = 500
export const WARN_BYTES = 200 * 1024 * 1024
export const WARN_TOKENS = 8000
