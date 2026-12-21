// Which Claude account a session runs in, when Akimbo runs several on one
// Mac. Pass has one identity per Mac; an account only decides where a card
// shows. The accounts come from Akimbo's own files, so a third or fourth
// account needs nothing set up here. Without Akimbo there are no accounts and
// every card shows everywhere.

import { execFile } from 'node:child_process'
import { readdir, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)
const APP = '/Applications/Claude.app/Contents/MacOS/Claude'
export const DEFAULT_DATA = join(homedir(), 'Library', 'Application Support', 'Claude')

export type Account = { name: string; dataDir: string; cliDir: string }

function akimboHome(env: NodeJS.ProcessEnv): string {
  return env.AKIMBO_HOME || join(homedir(), 'Library', 'Application Support', 'Akimbo')
}

/** NAME='x' or DATA_DIR=x lines, as Akimbo writes them (shell quoting or \ escapes). */
function confValue(text: string, key: string): string | null {
  const m = new RegExp(`^${key}=(.*)$`, 'm').exec(text)
  if (!m) return null
  const v = m[1].trim()
  if (/^'.*'$/.test(v) || /^".*"$/.test(v)) return v.slice(1, -1)
  return v.replace(/\\(.)/g, '$1')
}

/** Every Akimbo account on this Mac, the normal Claude first. Empty without Akimbo. */
export async function accounts(env: NodeJS.ProcessEnv = process.env): Promise<Account[]> {
  const home = akimboHome(env)
  let names: string[]
  try {
    names = (await readdir(join(home, '.profiles'))).filter(n => n.endsWith('.conf')).sort()
  } catch {
    return []
  }
  const main = await readFile(join(home, '.main.conf'), 'utf8').catch(() => '')
  const list: Account[] = [{ name: confValue(main, 'NAME') || 'Personal', dataDir: DEFAULT_DATA, cliDir: '' }]
  for (const file of names) {
    const name = file.slice(0, -'.conf'.length)
    const conf = await readFile(join(home, '.profiles', file), 'utf8').catch(() => '')
    list.push({ name, dataDir: confValue(conf, 'DATA_DIR') || join(home, name), cliDir: join(home, '.cli', name) })
  }
  return list
}

async function ps(args: string[]): Promise<string> {
  try {
    return (await run('ps', args, { timeout: 5000 })).stdout
  } catch {
    return ''
  }
}

/** The app data folder of the copy running Claude Code process `pid`, or null
 *  when it is not the desktop app (a terminal session). */
export async function dataDirOf(pid: number): Promise<string | null> {
  const cmd = (await ps(['-o', 'command=', '-p', String(pid)])).trim()
  const at = cmd.indexOf('/claude-code-fixed/')
  return at > 0 ? cmd.slice(0, at) : null
}

const same = (a: string, b: string) => a.replace(/\/+$/, '') === b.replace(/\/+$/, '')

/** The account this session runs in, or null when there are none or it cannot tell. */
export async function accountOf(env: NodeJS.ProcessEnv = process.env, all?: Account[]): Promise<string | null> {
  const list = all ?? (await accounts(env))
  if (list.length === 0) return null
  // A terminal started with an Akimbo alias (claude-work) has its own config folder.
  if (env.CLAUDE_CONFIG_DIR) {
    const hit = list.find(a => a.cliDir && same(a.cliDir, env.CLAUDE_CONFIG_DIR!))
    if (hit) return hit.name
  }
  const pid = Number(env.CLAUDE_PID)
  const dir = pid ? await dataDirOf(pid) : null
  if (!dir) return null // a plain terminal belongs to no one account, so it shows every card
  return list.find(a => same(a.dataDir, dir))?.name ?? (basename(dir) === 'Claude' ? list[0].name : null)
}

/** How many copies of the Claude app are running. A claude:// link only
 *  surely reaches this window when there is one: with more, macOS or
 *  Akimbo's sign-in helper may hand it to another. */
export async function copiesRunning(): Promise<number> {
  return (await ps(['-axo', 'command=']))
    .split('\n')
    .filter(l => l.startsWith(APP) && !l.includes('--type=')).length
}
