// What the Pass plugin keeps for one session.

export type CardFile = { path: string; role: 'read' | 'work' | 'media'; size: number }

export type Card = {
  id: string
  kind: 'pass' | 'return'
  dir: 'out' | 'in'
  state: 'draft' | 'queued' | 'delivered' | 'accepted' | 'declined' | 'returned' | 'closed'
  peer: { name: string; id: string }
  direction: string
  mode: 'review' | 'make'
  updated: string
  parent?: string
  root?: string
  folder?: string
  landed?: string
  leftOut: { path: string; reason: string }[]
  closedBy?: 'me' | 'them'
  problem?: string
  /** Accounts whose sessions show it; missing means every account. */
  shows?: string[]
  local?: boolean
  summary: { files: number; pages: number; media: number; bytes: number; tokens: number; changed?: number; added?: number; removed?: number }
  note?: string
  files?: CardFile[]
}

export type Cards = { v: 1; me: { name: string; id: string } | null; contacts: string[]; passes: Card[] }

/** `account`: the Claude account (from Akimbo) this session is in, or null. */
export type Where = { home: string; cards: string; isSetUp: boolean; account: string | null; linksComeHere: boolean }

/** A line the band shows under a pass after a press: what happened, or what to do. */
export type Said = { text: string; command?: string }

declare module 'claude-code' {
  interface PluginState {
    pass: {
      cards: Shaped<Cards | null>
      where: Shaped<Where | null>
      cwd: string
      surface: string
      looking: string | null
      said: Shaped<Record<string, Said>>
      busy: string | null
    }
  }
}
