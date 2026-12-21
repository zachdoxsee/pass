import { expect, mock, test } from 'claude-code/testing'

const BAND = {
  plugin: 'pass',
  component: 'AbovePrompt',
  surface: 'desktop',
  props: {
    hasSurvey: false,
    isCollapsed: false,
    isWorking: false,
    maxRows: 10,
    bodyColumns: 100,
    scroll: { offset: 0, bodyRows: 10 },
    view: {},
  },
} as const

const card = (over: Record<string, unknown>) => ({
  id: 'p1',
  kind: 'pass',
  dir: 'out',
  state: 'draft',
  peer: { name: 'Sam', id: 'c' },
  direction: 'Workshop the hook',
  mode: 'review',
  updated: '2026-12-20T00:00:00Z',
  root: '/work/shop',
  leftOut: [],
  summary: { files: 3, pages: 1, media: 1, bytes: 300000, tokens: 400 },
  note: 'Tighten the hook.',
  files: [],
  ...over,
})

/** Stands in for the engine and for ./app: records every command run. */
function engine(on: any, passes: unknown[], linksComeHere = false) {
  const ran: string[] = []
  const submitted: string[] = []
  const inputs: Record<string, any> = {}
  on('session.start', (_: unknown, e: any) => ({ cwd: e.cwd }))
  on('process.hookEnv', () => ({ value: {} }))
  on('tool.register', (_: unknown, e: any) => ({ value: { name: `mcp__pass__${e.name}` } }))
  on('command.register', () => ({ value: { command: 'pass' } }))
  const clock = mock.clock(on)
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('fs.stat', () => ({ value: { kind: 'file', size: 10, mtimeMs: 1 } }))
  on('fs.read', () => ({ value: JSON.stringify({ v: 1, me: { name: 'Alex', id: 'z' }, contacts: ['Sam'], passes }) }))
  on('prompt.submit', (_: unknown, e: any) => {
    submitted.push(e.text)
    return { text: e.text }
  })
  on('process.run', (_: unknown, e: any) => {
    const cmd = e.argv[0] === 'node' ? e.argv[2] : e.argv[0]
    ran.push(cmd)
    if (e.init?.stdin) inputs[cmd] = JSON.parse(e.init.stdin)
    const out =
      cmd === 'where'
        ? { ok: true, text: '/h', home: '/h', cards: '/h/cards.json', isSetUp: true, linksComeHere }
        : cmd === 'accept'
          ? { ok: true, text: 'Opened in /p.', folder: '/p', note: '/h/passes/p1/opening.md', link: 'claude://code/new?folder=%2Fp', message: 'SECRET NOTE TEXT', terminal: 'cd /p' }
          : { ok: true, text: `${cmd} done` }
    return { value: { exitCode: 0, stdout: JSON.stringify(out) + '\n', stderr: '' } }
  })
  return { ran, submitted, clock, inputs }
}

test('a session that passes nothing draws nothing', async ($, on) => {
  engine(on, [])
  await $.session.start({ cwd: '/work/other', surface: 'desktop', isInteractive: true })
  const ui = await $.ui.mount(BAND)
  expect(await ui.find({ type: 'Button' })).toBeUndefined()
  expect(await ui.find({ type: 'Text' })).toBeUndefined()
  await ui.unmount()
})

test('a draft from another project is not drawn here', async ($, on) => {
  engine(on, [card({})])
  await $.session.start({ cwd: '/work/other', surface: 'desktop', isInteractive: true })
  const ui = await $.ui.mount(BAND)
  expect(await ui.find({ type: 'Button' })).toBeUndefined()
  await ui.unmount()
})

test('the tool only prepares; Send is a press', async ($, on) => {
  const { ran } = engine(on, [card({})])
  await $.session.start({ cwd: '/work/shop', surface: 'desktop', isInteractive: true })
  const r: any = await $.tool.run({ tool: 'mcp__pass__pass', action: 'prepare', to: 'Sam', direction: 'x', note: 'y', files: [{ path: 'a', role: 'work' }] } as any)
  expect(JSON.stringify(r)).toContain('prepare done')
  expect(r.result).toBe('prepare done') // the engine takes a string here, not an object
  expect(ran).toEqual(['where', 'prepare'])

  const ui = await $.ui.mount(BAND)
  expect((await ui.find({ type: 'Text', text: /Pass to Sam: Workshop the hook/ }))?.text).toBeDefined()
  await ui.press({ key: 'send-p1' })
  expect(ran).toEqual(['where', 'prepare', 'send'])
  await ui.press({ key: 'discard-p1' })
  expect(ran.at(-1)).toBe('discard')
  await ui.unmount()
})

test('drafts come from the project folder, not the folder the shell sat in at start', async ($, on) => {
  const { inputs } = engine(on, [])
  on('session.root', () => ({ value: '/work/shop' }))
  await $.session.start({ cwd: '/work/shop/pipeline/out/handoff', surface: 'desktop', isInteractive: true })
  await $.tool.run({ tool: 'mcp__pass__pass', action: 'prepare', to: 'Sam', direction: 'x', note: 'y', files: [{ path: 'marketing/a.md', role: 'read' }] } as any)
  expect(inputs.prepare.root).toBe('/work/shop')
})

test('Accept and Decline run their commands; Accept opens the new session', async ($, on) => {
  const { ran, submitted } = engine(on, [card({ dir: 'in', state: 'delivered', peer: { name: 'Alex', id: 'z' }, root: undefined })])
  await $.session.start({ cwd: '/anywhere', surface: 'desktop', isInteractive: true })
  const ui = await $.ui.mount(BAND)
  await ui.press({ key: 'decline-p1' })
  expect(ran.at(-1)).toBe('decline')
  await ui.press({ key: 'accept-p1' })
  expect(ran.at(-1)).toBe('accept')
  // This copy does not catch claude:// links, so it asks this window to start the session.
  expect(submitted.length).toBe(1)
  expect(submitted[0]).toContain('Start a new session in the folder /p')
  expect(submitted[0]).toContain('/h/passes/p1/opening.md')
  expect(submitted[0]).not.toContain('SECRET NOTE TEXT') // the sender's words never reach this session
  await ui.unmount()
})

test('Accept in the app starts the session here even when the app attached after start', async ($, on) => {
  // The desktop app attaches after session.start, so the start saw no surface.
  const { ran, submitted } = engine(on, [card({ dir: 'in', state: 'delivered', peer: { name: 'Alex', id: 'z' }, root: undefined })])
  await $.session.start({ cwd: '/anywhere', surface: null, isInteractive: true })
  const ui = await $.ui.mount(BAND)
  await ui.press({ key: 'accept-p1' })
  expect(ran.at(-1)).toBe('accept')
  expect(submitted.length).toBe(1)
  expect(submitted[0]).toContain('Start a new session in the folder /p')
  await ui.unmount()
})

test('Accept in a terminal still shows the command to run', async ($, on) => {
  const { submitted } = engine(on, [card({ dir: 'in', state: 'delivered', peer: { name: 'Alex', id: 'z' }, root: undefined })])
  await $.session.start({ cwd: '/anywhere', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  await ui.press({ key: 'accept-p1' })
  expect(submitted.length).toBe(0)
  expect((await ui.find({ type: 'Text', text: /Open it in a new terminal/ }))?.text).toBeDefined()
  await ui.unmount()
})

test('Accept opens the link when links come to this copy', async ($, on) => {
  const { ran, submitted } = engine(on, [card({ dir: 'in', state: 'delivered', root: undefined })], true)
  await $.session.start({ cwd: '/anywhere', surface: 'desktop', isInteractive: true })
  const ui = await $.ui.mount(BAND)
  await ui.press({ key: 'accept-p1' })
  expect(ran.slice(-2)).toEqual(['accept', 'open'])
  expect(submitted.length).toBe(0)
  await ui.unmount()
})

test('in a pass session, Close and send back asks Claude for the note and sends nothing', async ($, on) => {
  const { ran, submitted } = engine(on, [card({ dir: 'in', state: 'accepted', folder: '/p', root: undefined })])
  await $.session.start({ cwd: '/p', surface: 'desktop', isInteractive: true })
  const ui = await $.ui.mount(BAND)
  await ui.press({ key: 'back-p1' })
  expect(submitted[0]).toContain('call the pass tool with action "close"')
  expect(ran).toEqual(['where'])
  await ui.unmount()
})

test('a closed pass says so and offers nothing to press', async ($, on) => {
  engine(on, [card({ dir: 'in', state: 'closed', closedBy: 'them', folder: '/p', peer: { name: 'Alex', id: 'z' }, root: undefined })])
  await $.session.start({ cwd: '/p/scripts', surface: 'desktop', isInteractive: true })
  const ui = await $.ui.mount(BAND)
  expect((await ui.find({ type: 'Text', text: /Alex closed this pass/ }))?.text).toBeDefined()
  expect(await ui.find({ type: 'Button' })).toBeUndefined()
  await ui.unmount()
})

test('typing /pass send sends the one draft here, like the button', async ($, on) => {
  const { ran } = engine(on, [card({})])
  await $.session.start({ cwd: '/work/shop/scripts', surface: 'desktop', isInteractive: true })
  const r: any = await $.command.run({ command: 'pass', args: 'send', origin: { kind: 'composer' } } as any)
  expect(ran.includes('send')).toBe(true)
  expect(r.text.startsWith('Sending to Sam')).toBe(true)
})

test('/pass send from anything but the person does nothing', async ($, on) => {
  const { ran } = engine(on, [card({})])
  await $.session.start({ cwd: '/work/shop', surface: 'desktop', isInteractive: true })
  const r: any = await $.command.run({ command: 'pass', args: 'send', origin: { kind: 'plugin', name: 'x' } } as any)
  expect(ran.includes('send')).toBe(false)
  expect(r.text).toBe('/pass send only works when you type it yourself.')
})

test('/pass send with two drafts asks which', async ($, on) => {
  const { ran } = engine(on, [card({}), card({ id: 'p2', direction: 'Other' })])
  await $.session.start({ cwd: '/work/shop', surface: 'desktop', isInteractive: true })
  const r: any = await $.command.run({ command: 'pass', args: 'send', origin: { kind: 'composer' } } as any)
  expect(ran.includes('send')).toBe(false)
  expect(r.text.startsWith('More than one draft')).toBe(true)
  const r2: any = await $.command.run({ command: 'pass', args: 'send p2', origin: { kind: 'composer' } } as any)
  expect(ran.includes('send')).toBe(true)
  expect(r2.text.includes('Other')).toBe(true)
})

test('typing /pass accept accepts the pass waiting here', async ($, on) => {
  const { ran, submitted, clock } = engine(on, [card({ dir: 'in', state: 'delivered', root: undefined })])
  await $.session.start({ cwd: '/anywhere', surface: 'desktop', isInteractive: true })
  const r: any = await $.command.run({ command: 'pass', args: 'accept', origin: { kind: 'composer' } } as any)
  expect(ran.includes('accept')).toBe(true)
  expect(r.text.includes('Starting a new session')).toBe(true)
  expect(submitted.length).toBe(0)
  await clock.advance(2000)
  expect(submitted.length).toBe(1)
  expect(submitted[0].includes('SECRET NOTE TEXT')).toBe(false)
})
