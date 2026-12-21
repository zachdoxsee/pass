// Pass, inside Claude. One tool the model loads only when someone says "pass
// this to <name>", one /pass command, a row above the prompt with the buttons,
// and a pane with the whole note. All the work is in ../app (the plugin's own app folder); this file draws
// and presses buttons. Nothing here sends: Send, Accept and the rest run only
// from a person's press.

import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Card, Cards, Said, Where } from '../types'

const PANE = 'pass'
const TOOL = 'mcp__pass__pass'

const cards = atom({ plugin: 'pass', key: 'cards' } as const, null, { shape: 'cards-1' })
const where = atom({ plugin: 'pass', key: 'where' } as const, null, { shape: 'where-1' })
const cwdAtom = atom({ plugin: 'pass', key: 'cwd' } as const, '')
const surfaceAtom = atom({ plugin: 'pass', key: 'surface' } as const, '')
const looking = atom({ plugin: 'pass', key: 'looking' } as const, null)
const said = atom({ plugin: 'pass', key: 'said' } as const, {}, { shape: 'said-1' })
const busy = atom({ plugin: 'pass', key: 'busy' } as const, null)

type Reply = { ok: boolean; text: string; [k: string]: unknown }

const inside = (a: string, b: string) => a === b || a.startsWith(b.endsWith('/') ? b : `${b}/`)

function mb(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`
  return `${(bytes / 1024 / 1024).toFixed(bytes < 10 * 1024 * 1024 ? 1 : 0)} MB`
}

function sizeOf(c: Card): string {
  const s = c.summary
  if (c.kind === 'return') return `${s.changed ?? 0} changed, ${s.added ?? 0} new, ${s.removed ?? 0} removed`
  const total = s.files + s.pages + s.media
  return `${total} file${total === 1 ? '' : 's'}, ${mb(s.bytes)}`
}

const TOOL_SPEC = {
  name: 'pass',
  title: 'Pass',
  searchHint: 'pass work to a person, hand off, send back',
  whenToUse: 'The person says to pass, hand off or send work to someone by name, or to send a pass back.',
  description:
    'Pass work to someone the person paired with, or send it back. Makes a draft only: nothing goes until the person presses Send on the card. ' +
    'prepare: to (their name, or another of the person\'s own Claude accounts), direction (one line), note (under 500 words: the goal, what good looks like, where to start), files [{path, role}] relative to the project, role read (context), work (to change) or media. ' +
    'close: in a session working on a pass, note (what changed and why, what is left). list: what is open. Answers are one or two lines; do not read the files to check.',
  inputSchema: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['prepare', 'close', 'list'] },
      to: { type: 'string' },
      direction: { type: 'string' },
      note: { type: 'string' },
      mode: { type: 'string', enum: ['review', 'make'] },
      files: {
        type: 'array',
        items: {
          type: 'object',
          properties: { path: { type: 'string' }, role: { type: 'string', enum: ['read', 'work', 'media'] } },
          required: ['path', 'role'],
        },
      },
      keys: { type: 'array', items: { type: 'string' }, description: 'Names of keys they need their own of, never values.' },
      id: { type: 'string', description: 'A draft to replace.' },
    },
    required: ['action'],
  },
} as const

let env: Record<string, string> = {}
let cardsPath = ''
let seen = -1
/** A session start a typed /pass accept asked for; the timer submits it, since a command cannot. */
let later: { text: string; consent: string } | null = null

function cli(root: string): string {
  return `${root}/app/cli.ts`
}

async function run($: EngineInterface, cmd: string, input: unknown = {}, timeoutMs = 60_000): Promise<Reply> {
  try {
    const out = await $.process.run(['node', cli($.plugin.root), cmd], { stdin: JSON.stringify(input), env, timeoutMs })
    const line = out.stdout.trim().split('\n').pop() ?? ''
    try {
      return JSON.parse(line) as Reply
    } catch {
      return { ok: false, text: out.stderr.trim().split('\n').slice(-1)[0] || 'Pass did not answer.' }
    }
  } catch (e) {
    return { ok: false, text: `Pass could not run: ${(e as Error).message}. It needs Node 24 or newer on the PATH.` }
  }
}

/** The network library is fetched once, when the person types /pass name. */
async function ensureDeps($: EngineInterface): Promise<string | null> {
  const app = `${$.plugin.root}/app`
  const have = await $.fs.stat(`${app}/node_modules/@number0/iroh/package.json`).then(() => true, () => false)
  if (have) return null
  try {
    const out = await $.process.run(['npm', 'ci', '--omit=dev', '--no-audit', '--no-fund'], { cwd: app, env, timeoutMs: 300_000 })
    return out.exitCode === 0 ? null : `Could not fetch Pass's network library: ${out.stderr.trim().split('\n').slice(-1)[0]}`
  } catch (e) {
    return `Could not run npm: ${(e as Error).message}. Pass needs Node 24 or newer.`
  }
}

async function startWatching($: EngineInterface): Promise<boolean> {
  const w = await run($, 'where')
  if (!w.ok) return false
  const info: Where = { home: String(w.home), cards: String(w.cards), isSetUp: !!w.isSetUp, account: typeof w.account === 'string' ? w.account : null, linksComeHere: !!w.linksComeHere }
  await update($, where, () => info)
  const first = !cardsPath
  cardsPath = info.cards
  await refresh($, true)
  if (first) $.clock.every(2000, () => refresh($))
  return true
}

async function refresh($: EngineInterface, force = false): Promise<void> {
  if (later && !force) {
    const p = later
    later = null
    await $.prompt.submit(p).catch(() => {})
  }
  await here($)
  if (!cardsPath) return
  try {
    const st = await $.fs.stat(cardsPath)
    if (!force && st.mtimeMs === seen) return
    seen = st.mtimeMs
    const next = JSON.parse(await $.fs.read(cardsPath)) as Cards
    await update($, cards, () => next)
  } catch {}
}

/** The session's project folder, read fresh each time. A shell cd, or a
 *  plugin reload while the shell sat in a subfolder, must not move where
 *  drafts are made from and which cards show. */
async function here($: EngineInterface): Promise<string> {
  const kept = await read($, cwdAtom)
  const root = await $.session.root().catch(() => '')
  if (root && root !== kept) await update($, cwdAtom, () => root)
  return root || kept
}

async function tell($: EngineInterface, id: string, s: Said | null): Promise<void> {
  await update($, said, all => {
    const next = { ...all }
    if (s) next[id] = s
    else delete next[id]
    return next
  })
}

/** The cards this session shows and acts on: drafts made in this project,
 *  everything waiting for an answer, and passes being worked on here, each
 *  only in the Claude accounts it belongs to. */
function relevant(all: Card[], cwd: string, notes: Record<string, Said>, account: string | null): Card[] {
  const byId = new Map(all.map(c => [c.id, c]))
  return all.filter(c => {
    if (account && c.shows && !c.shows.includes(account)) return false
    if (c.dir === 'out' && c.kind === 'pass' && (c.state === 'draft' || c.state === 'queued')) return !!c.root && (inside(cwd, c.root) || inside(c.root, cwd))
    if (c.dir === 'out' && c.kind === 'return' && (c.state === 'draft' || c.state === 'queued')) {
      const p = c.parent ? byId.get(c.parent) : undefined
      return !!p?.folder && inside(cwd, p.folder)
    }
    if (c.dir === 'in' && c.state === 'delivered') return true
    if (c.dir === 'in' && c.kind === 'pass' && c.folder && inside(cwd, c.folder)) return ['accepted', 'closed'].includes(c.state)
    return !!notes[c.id]
  })
}

/** A typed /pass send, discard, accept or decline: the same as the button,
 *  for when no card is drawn. It acts only when exactly one card fits. */
async function typed($: EngineInterface, verb: string, arg: string): Promise<string> {
  await refresh($, true)
  const all = (await read($, cards))?.passes ?? []
  const cwd = await here($)
  const want = verb === 'send' || verb === 'discard' ? 'draft' : 'delivered'
  let fit = relevant(all, cwd, {}, (await read($, where))?.account ?? null).filter(c => c.state === want && (want === 'draft' ? c.dir === 'out' : c.dir === 'in'))
  if (verb === 'decline') fit = fit.filter(c => c.kind === 'pass')
  if (arg) fit = fit.filter(c => c.id === arg || c.peer.name.toLowerCase() === arg.toLowerCase())
  const what = want === 'draft' ? 'draft' : 'pass waiting for you'
  if (fit.length === 0) return `There is no ${what} here${arg ? ` matching ${arg}` : ''}. Type /pass list to see them all.`
  if (fit.length > 1) return `More than one ${what}. Type /pass ${verb} and one of: ${fit.map(c => `${c.id} (${c.peer.name}: ${c.direction})`).join('; ')}`
  const c = fit[0]
  if (verb === 'accept') {
    await acceptPass($, c, true)
    return (await read($, said))[c.id]?.text ?? 'Accepted.'
  }
  const r = await press($, c.id, verb)
  if (!r.ok) return r.text
  if (verb === 'send') return `${c.kind === 'return' ? 'Sending back to' : 'Sending to'} ${c.peer.name}: ${c.direction}. It goes when their Mac is awake. ${r.text}`.trim()
  return r.text
}

/** Runs one button's command, shows what came back, and redraws. */
async function press($: EngineInterface, id: string, cmd: string, input: unknown = { id }): Promise<Reply> {
  await update($, busy, () => id)
  try {
    const r = await run($, cmd, input, 120_000)
    await tell($, id, r.ok ? null : { text: r.text })
    await refresh($, true)
    return r
  } finally {
    await update($, busy, () => null)
  }
}

/** Whether the person is in the Claude app now. The app attaches after the
 *  session starts, so what session.start saw is often empty there: ask at
 *  the press, and use the surface the press came from first. */
async function inApp($: EngineInterface, from?: string): Promise<boolean> {
  if (from) return from === 'desktop'
  const now = await $.session.surfaces().catch(() => [] as readonly string[])
  return now.includes('desktop') || (await read($, surfaceAtom)) === 'desktop'
}

async function acceptPass($: EngineInterface, c: Card, typed = false, from?: string): Promise<void> {
  const r = await press($, c.id, 'accept')
  if (!r.ok) return
  if (c.kind === 'return') return tell($, c.id, { text: r.text })
  const w = await read($, where)
  const desktop = await inApp($, from)
  if (desktop && w?.linksComeHere) {
    await $.process.run(['open', String(r.link)])
    return tell($, c.id, { text: `${r.text} A new session opened with ${c.peer.name}'s note filled in. Read it, then send it.` })
  }
  if (desktop) {
    // Another app copy would catch the link, so ask this session to start it here.
    await tell($, c.id, { text: `${r.text} Starting a new session for it in this window.` })
    const ask = {
      // Only the note's path goes into this session, never its text: the
      // note is for the new session, and nothing in it should steer this one.
      text: `Start a new session in the folder ${r.folder} (fresh context, user asked) whose first message is exactly: "Read ${r.note} and do what it asks. It is a pass from ${c.peer.name}." Do not open that file here.`,
      consent: 'Accepted a pass',
    }
    if (typed) later = ask
    else await $.prompt.submit(ask)
    return
  }
  return tell($, c.id, { text: `${r.text} Open it in a new terminal:`, command: String(r.terminal) })
}

async function sendBack($: EngineInterface, c: Card): Promise<void> {
  await tell($, c.id, { text: 'Claude is writing the note. The return waits for your Send back.' })
  await $.prompt.submit({
    text: `Pass: write ${c.peer.name} a short note (under 200 words) on what you changed and why, and anything left to do. Then call the pass tool with action "close" and that note. It only makes a draft; ${c.peer.name} gets nothing until Send back is pressed or /pass send is typed.`,
    consent: 'Pressed Close and send back',
  })
}


export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    env = await $.process.hookEnv().catch(() => ({}))
    await update($, cwdAtom, () => e.cwd)
    await here($)
    await update($, surfaceAtom, () => e.surface ?? '')
    await $.tool.register({ ...TOOL_SPEC, inputSchema: TOOL_SPEC.inputSchema as unknown as Record<string, unknown> })
    await $.command.register({ name: 'pass', description: 'Pass: send, accept, decline, discard, list, pair, join <code>, here <name>, name <you>, open' })
    cardsPath = ''
    await startWatching($)
    return next(e)
  })

  on('tool.run', { tool: TOOL }, async ($, e) => {
    const input = e as unknown as Record<string, any>
    const cwd = await here($)
    let r: Reply
    if (input.action === 'prepare') {
      r = await run($, 'prepare', { ...input, root: cwd }, 300_000)
    } else if (input.action === 'close') {
      r = await run($, 'close', { folder: cwd, note: input.note ?? '', direction: input.direction }, 300_000)
    } else if (input.action === 'list') {
      r = await run($, 'list')
    } else {
      r = { ok: false, text: 'action is prepare, close or list.' }
    }
    await refresh($, true)
    return { result: r.text, content: [{ type: 'text', text: r.text }], ...(r.ok ? {} : { isError: true }) } as any
  }).catch(() => ({ deny: 'Pass failed to answer. Nothing was sent.' }))

  on('command.run', { command: 'pass' }, async ($, e) => {
    const [verb = '', ...rest] = e.args.trim().split(/\s+/)
    const arg = rest.join(' ')
    let r: Reply
    if (verb === 'name') {
      const missing = await ensureDeps($)
      if (missing) return { text: missing }
      r = await run($, 'setup', { name: arg })
    }
    else if (verb === 'pair') r = await run($, 'pair')
    else if (verb === 'join') r = await run($, 'join', { code: arg }, 90_000)
    else if (verb === 'here') r = await run($, 'here', { name: arg })
    else if (verb === 'open') {
      await $.ui.open({ id: PANE, title: 'Pass' })
      return { text: 'Pass is open beside the chat.' }
    } else if (['send', 'discard', 'accept', 'decline'].includes(verb)) {
      // Only the person's own message counts as a press: never a plugin, a
      // schedule, another session, or anything the engine cannot vouch for.
      if (!['composer', 'bridge', 'sdk'].includes(e.origin?.kind)) return { text: `/pass ${verb} only works when you type it yourself.` }
      return { text: await typed($, verb, arg) }
    } else r = await run($, 'list')
    if (verb === 'name' && r.ok) await startWatching($)
    await refresh($, true)
    return { text: r.text }
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey) return next(e)
    const all = (await read($, cards))?.passes ?? []
    if (all.length === 0) return next(e)
    const cwd = await read($, cwdAtom)
    const notes = await read($, said)
    const working = await read($, busy)

    const mine = relevant(all, cwd, notes, (await read($, where))?.account ?? null)
    if (mine.length === 0) return next(e)

    const { Box, Text, Button } = $.ui.resolve(e)
    const look = async (c: Card) => {
      await update($, looking, () => c.id)
      await $.ui.open({ id: PANE, title: 'Pass' })
    }

    const row = (c: Card) => {
      const s = notes[c.id]
      const isBusy = working === c.id
      let line = ''
      let buttons: unknown[] = []
      if (c.dir === 'out' && c.state === 'draft') {
        line = c.kind === 'return' ? `Back to ${c.peer.name}: ${sizeOf(c)}` : `Pass to ${c.peer.name}: ${c.direction} (${sizeOf(c)})`
        if (c.leftOut.length) line += `. Left out: ${c.leftOut.slice(0, 2).map(l => l.path).join(', ')}${c.leftOut.length > 2 ? '…' : ''}`
        if (c.problem) line += `. ${c.problem}`
        buttons = [
          <Button key={`look-${c.id}`} label="See note" dimColor onPress={() => look(c)} />,
          <Button key={`discard-${c.id}`} label="Discard" onPress={() => press($, c.id, 'discard')} />,
          <Button key={`send-${c.id}`} label={c.kind === 'return' ? 'Send back' : 'Send'} variant="primary" onPress={() => press($, c.id, 'send')} />,
        ]
      } else if (c.dir === 'out' && c.state === 'queued') {
        line = `Sending to ${c.peer.name}: ${c.direction}. It goes when their Mac is awake.`
      } else if (c.dir === 'in' && c.state === 'delivered') {
        line = c.kind === 'return' ? `${c.peer.name} sent it back: ${sizeOf(c)}` : `${c.peer.name} passed you: ${c.direction} (${sizeOf(c)})`
        buttons = [
          <Button key={`look-${c.id}`} label="Look first" dimColor onPress={() => look(c)} />,
          ...(c.kind === 'pass' ? [<Button key={`decline-${c.id}`} label="Decline" onPress={() => press($, c.id, 'decline')} />] : []),
          <Button key={`accept-${c.id}`} label="Accept" variant="primary" onPress={p => acceptPass($, c, false, p.surface)} />,
        ]
      } else if (c.dir === 'in' && c.kind === 'pass' && c.state === 'accepted') {
        line = `Working on ${c.peer.name}'s pass: ${c.direction}`
        const drafting = all.some(x => x.dir === 'out' && x.kind === 'return' && x.parent === c.id && (x.state === 'draft' || x.state === 'queued'))
        if (!drafting) buttons = [<Button key={`back-${c.id}`} label="Close and send back" variant="primary" onPress={() => sendBack($, c)} />]
      } else if (c.dir === 'in' && c.kind === 'pass' && c.state === 'closed') {
        line = c.closedBy === 'them' ? `${c.peer.name} closed this pass. Your files stay here; it cannot be sent back.` : 'You closed this pass.'
      } else {
        line = ''
      }
      return (
        <Box key={c.id} flexDirection="column">
          {line !== '' && (
            <Box gap="sm" justifyContent="space-between">
              <Text wrap="truncate-end">{line}</Text>
              {isBusy ? <Text dimColor>Working…</Text> : <Box gap="sm">{buttons as any}</Box>}
            </Box>
          )}
          {s && <Text dimColor>{s.text}</Text>}
          {s?.command && <Box mono><Text>{s.command}</Text></Box>}
        </Box>
      )
    }

    const shown = mine.slice(0, 3)
    return (
      <Box flexDirection="column" gap="sm">
        {shown.map(row)}
        {mine.length > shown.length && (
          <Button key="more" label={`${mine.length - shown.length} more in Pass`} dimColor onPress={() => $.ui.open({ id: PANE, title: 'Pass' })} />
        )}
      </Box>
    )
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button } = $.ui.resolve(e)
    const data = await read($, cards)
    const w = await read($, where)
    if (!data?.me) {
      return (
        <Box flexDirection="column" gap="sm">
          <Text>Pass is not set up on this Mac.</Text>
          <Text dimColor>Type /pass name followed by the name people know you by, then /pass pair.</Text>
        </Box>
      )
    }
    const all = data.passes
    const id = await read($, looking)
    const c = (id && all.find(x => x.id === id)) || null
    const open = all.filter(x => x.kind === 'pass' && ['delivered', 'accepted', 'queued'].includes(x.state) && (!w?.account || !x.shows || x.shows.includes(w.account)))
    return (
      <Box flexDirection="column" gap="md">
        <Text dimColor>
          You are {data.me.name}{w?.account ? `, in ${w.account}` : ''}. Paired with {data.contacts.length ? data.contacts.join(', ') : 'no one yet (/pass pair)'}.
          {w && w.home.endsWith('/.pass') ? '' : ` Home: ${w?.home}`}
        </Text>
        {c && (
          <Box flexDirection="column" gap="sm">
            <Text bold>
              {c.dir === 'out' ? `To ${c.peer.name}` : `From ${c.peer.name}`}: {c.direction}
            </Text>
            <Text dimColor>
              {c.mode === 'make' ? 'Make it' : 'Review'} · {sizeOf(c)} · about {c.summary.tokens} tokens to read
            </Text>
            <Box flexDirection="column">
              {(c.note ?? '').split('\n').map(l => (
                <Text>{l === '' ? ' ' : l}</Text>
              ))}
            </Box>
            {c.files && c.files.length > 0 && (
              <Box flexDirection="column">
                {c.files.map(f => (
                  <Text dimColor>
                    {f.role.padEnd(5)} {f.path} ({mb(f.size)})
                  </Text>
                ))}
                {c.summary.files + c.summary.pages + c.summary.media > c.files.length && <Text dimColor>and more</Text>}
              </Box>
            )}
            {c.leftOut.length > 0 && (
              <Box flexDirection="column">
                <Text>Left out:</Text>
                {c.leftOut.map(l => (
                  <Text dimColor>
                    {l.path}: {l.reason}
                  </Text>
                ))}
              </Box>
            )}
          </Box>
        )}
        <Box flexDirection="column" gap="sm">
          <Text bold>Open passes</Text>
          {open.length === 0 && <Text dimColor>None.</Text>}
          {open.map(x => (
            <Box key={x.id} gap="sm" justifyContent="space-between">
              <Button key={`see-${x.id}`} plain dimColor label={`${x.dir === 'out' ? 'To' : 'From'} ${x.peer.name}: ${x.direction} (${x.state})`} onPress={() => update($, looking, () => x.id)} />
              <Button key={`end-${x.id}`} label="Close" onPress={() => press($, x.id, 'end')} />
            </Box>
          ))}
        </Box>
      </Box>
    )
  })
}
