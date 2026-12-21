// node cli.ts <command>, with JSON on stdin. Prints one JSON object:
// { ok: true, text, ... } or { ok: false, text }. The plugin is its only
// caller; a person can run it too.

import * as core from './core.ts'
import { ensurePassd, isMain } from './passd.ts'
import { accountOf, copiesRunning } from './accounts.ts'
import { defaultHome, store } from './store.ts'

/** `account`: the Claude account (from Akimbo) the command came from, or null. */
type Handler = (home: string, input: any, account: string | null) => Promise<core.Reply>

const needsPassd = new Set(['send', 'end', 'decline', 'pair', 'up'])

const commands: Record<string, Handler> = {
  setup: core.setup,
  prepare: core.prepare,
  send: core.send,
  discard: core.discard,
  accept: core.accept,
  decline: core.decline,
  close: core.close,
  end: core.end,
  list: core.list,
  pair: core.pair,
  join: core.join_,
  here: core.here,
  up: async home => ({ ok: true, text: `The background program is ${await ensurePassd(home)}.` }),
  /** For the plugin, once per session: where to read cards, which account
   *  this session is in, and whether a claude:// link surely opens in this
   *  window (only when one copy of the app runs). */
  where: async (home, _input, account) => {
    const set = !!(await store(home).device())
    if (set) await ensurePassd(home)
    return { ok: true, text: home, home, cards: store(home).paths.cards, isSetUp: set, account, linksComeHere: (await copiesRunning()) === 1 }
  },
}

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return ''
  let data = ''
  for await (const chunk of process.stdin) data += chunk
  return data
}

export async function run(cmd: string, input: unknown, home?: string): Promise<core.Reply | { ok: false; text: string }> {
  const fn = commands[cmd]
  if (!fn) return { ok: false, text: `Unknown command. Use one of: ${Object.keys(commands).join(', ')}.` }
  try {
    home ??= defaultHome()
    if (needsPassd.has(cmd) && cmd !== 'up') await ensurePassd(home)
    return await fn(home, input ?? {}, await accountOf())
  } catch (e) {
    return { ok: false, text: (e as Error).message }
  }
}

if (isMain(import.meta.url)) {
  const raw = (await readStdin()).trim()
  let input: unknown = {}
  try {
    input = raw ? JSON.parse(raw) : {}
  } catch {
    process.stdout.write(JSON.stringify({ ok: false, text: 'The input is not JSON.' }) + '\n')
    process.exit(1)
  }
  const out = await run(process.argv[2] ?? '', input)
  process.stdout.write(JSON.stringify(out) + '\n')
  process.exit(out.ok ? 0 : 1)
}
