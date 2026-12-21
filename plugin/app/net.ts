// The wire. Iroh connects two Macs by device id, through a public relay that
// only introduces them and then directly when it can; every link is
// encrypted end to end to the device keys. On top of that, small framed
// messages and a pass's bytes.

import iroh from '@number0/iroh'
import { scryptSync } from 'node:crypto'
import { open } from 'node:fs/promises'
import { idOf, signer, verify } from './keys.ts'
import type { Header } from './pack.ts'

const { Endpoint, EndpointAddr, EndpointId, presetN0, SecretKey } = iroh
type Ep = InstanceType<typeof Endpoint>
type Conn = Awaited<ReturnType<Ep['connect']>>
type Bi = Awaited<ReturnType<Conn['openBi']>>
export type { Ep, Conn, Bi }

export const ALPN = Array.from(Buffer.from('pass/1'))
export const ALPN_PAIR = Array.from(Buffer.from('pass-pair/1'))
const FRAME_MAX = 8 * 1024 * 1024
export const CHUNK = 1024 * 1024

export async function bind(secretHex: string, alpns: number[][]): Promise<Ep> {
  const b = Endpoint.builder()
  presetN0(b)
  b.secretKey(Array.from(Buffer.from(secretHex, 'hex')))
  b.alpns(alpns)
  const ep = await b.bind()
  await withTimeout(ep.online(), 15_000, 'Could not reach the network.')
  return ep
}

export function withTimeout<T>(p: Promise<T>, ms: number, why: string): Promise<T> {
  let t: NodeJS.Timeout
  return Promise.race([
    p.finally(() => clearTimeout(t)),
    new Promise<T>((_, reject) => {
      t = setTimeout(() => reject(new Error(why)), ms)
      t.unref()
    }),
  ])
}

export async function connect(ep: Ep, id: string, alpn: number[], ms = 20_000): Promise<Conn> {
  return withTimeout(ep.connect(new EndpointAddr(EndpointId.fromString(id)), alpn), ms, 'They are not reachable right now.')
}

export async function writeFrame(bi: Bi, value: unknown): Promise<void> {
  const body = Buffer.from(JSON.stringify(value))
  const len = Buffer.alloc(4)
  len.writeUInt32BE(body.length)
  await bi.send.writeAll(Array.from(Buffer.concat([len, body])))
}

export async function readFrame<T = Record<string, unknown>>(bi: Bi, ms = 60_000): Promise<T> {
  const len = Buffer.from(await withTimeout(bi.recv.readExact(4), ms, 'The other side went quiet.')).readUInt32BE(0)
  if (len > FRAME_MAX) throw new Error('A message too large to read.')
  return JSON.parse(Buffer.from(await withTimeout(bi.recv.readExact(len), ms, 'The other side went quiet.')).toString('utf8'))
}

export async function readBytes(bi: Bi, n: number): Promise<Buffer> {
  return Buffer.from(await withTimeout(bi.recv.readExact(n), 60_000, 'The connection stalled.'))
}

/** Sends a pass's bytes, all but the entries the receiver said it has. */
export async function sendBody(bi: Bi, file: string, header: Header, skip: Set<number>): Promise<void> {
  const fh = await open(file, 'r')
  try {
    let pos = header.bodyStart
    const buf = Buffer.alloc(CHUNK)
    for (let i = 0; i < header.manifest.files.length; i++) {
      const size = header.manifest.files[i].size
      if (skip.has(i)) {
        pos += size
        continue
      }
      let left = size
      while (left > 0) {
        const { bytesRead } = await fh.read(buf, 0, Math.min(CHUNK, left), pos)
        if (bytesRead === 0) throw new Error('The package ended early.')
        await bi.send.writeAll(Array.from(buf.subarray(0, bytesRead)))
        pos += bytesRead
        left -= bytesRead
      }
    }
  } finally {
    await fh.close()
  }
}

export function closeQuietly(conn: Conn | null | undefined, reason = ''): void {
  try {
    conn?.close(0n, Array.from(Buffer.from(reason)))
  } catch {}
}

// Pairing. One person shows a code; the other types it. Both pairing keys
// come from the code, so only someone who knows it can find or answer the
// host, and each side then signs with its device key to prove its id.

const CODE_ABC = '23456789abcdefghjkmnpqrstuvwxyz'
export const CODE_MINUTES = 10

export function newCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(10))
  return Array.from(bytes, b => CODE_ABC[b % CODE_ABC.length]).join('')
}

export function cleanCode(code: string): string {
  return code.toLowerCase().replace(/[^a-z0-9]/g, '')
}

function pairKey(code: string, role: 'host' | 'join'): string {
  return scryptSync(cleanCode(code), `pass-pair-${role}`, 32, { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }).toString('hex')
}

type Me = { name: string; id: string; secret: string }
type Hello = { name: string; id: string; sig: string }

function hello(me: Me, code: string, role: 'host' | 'join'): Hello {
  return { name: me.name, id: me.id, sig: signer(me.secret)(Buffer.from(`pass-pair:${role}:${cleanCode(code)}:${me.id}`)) }
}

function checkHello(h: Hello, code: string, role: 'host' | 'join'): { name: string; id: string } {
  if (typeof h?.name !== 'string' || typeof h?.id !== 'string' || typeof h?.sig !== 'string') throw new Error('A bad pairing answer.')
  if (!verify(h.id, Buffer.from(`pass-pair:${role}:${cleanCode(code)}:${h.id}`), h.sig)) throw new Error('The pairing answer is not signed by its device.')
  return { name: h.name.slice(0, 60), id: h.id }
}

/** Waits for the one person holding `code`, for up to ten minutes. */
export function pairHost(me: Me, code: string, ms = CODE_MINUTES * 60_000, save: (them: { name: string; id: string }) => Promise<void> = async () => {}): { done: Promise<{ name: string; id: string }>; stop: () => void } {
  let stopped = false
  let ep: Ep | null = null
  const joinId = idOf(pairKey(code, 'join'))
  const done = (async () => {
    ep = await bind(pairKey(code, 'host'), [ALPN_PAIR])
    const until = Date.now() + ms
    try {
      while (!stopped && Date.now() < until) {
        const inc = await withTimeout(ep.acceptNext(), until - Date.now(), 'The pairing code ran out.')
        if (!inc) break
        let conn: Conn | null = null
        try {
          conn = await (await inc.accept()).connect()
          if (conn.remoteId().toString() !== joinId) {
            closeQuietly(conn, 'wrong code')
            continue
          }
          const bi = await conn.acceptBi()
          const them = checkHello(await readFrame<Hello>(bi, 20_000), code, 'join')
          await writeFrame(bi, hello(me, code, 'host'))
          await readFrame(bi, 20_000) // their thanks
          await save(them) // saved here before they hear it worked, so either side can pass at once
          await writeFrame(bi, { saved: true })
          await bi.send.finish()
          return them
        } catch {
          closeQuietly(conn)
        } finally {
          // one person only: the code is spent once anyone answers correctly
        }
      }
      throw new Error('The pairing code ran out.')
    } finally {
      await (ep as Ep | null)?.close().catch(() => {})
    }
  })()
  return {
    done,
    stop: () => {
      stopped = true
      void (ep as Ep | null)?.close().catch(() => {})
    },
  }
}

export async function pairJoin(me: Me, code: string): Promise<{ name: string; id: string }> {
  const ep = await bind(pairKey(code, 'join'), [ALPN_PAIR])
  let conn: Conn | null = null
  try {
    conn = await connect(ep, idOf(pairKey(code, 'host')), ALPN_PAIR, 30_000).catch(() => {
      throw new Error('No one is waiting with that code. Check it, or ask for a new one.')
    })
    const bi = await conn.openBi()
    await writeFrame(bi, hello(me, code, 'join'))
    const them = checkHello(await readFrame<Hello>(bi, 20_000), code, 'host')
    await writeFrame(bi, { ok: true })
    await bi.send.finish()
    await readFrame(bi, 20_000).catch(() => {
      throw new Error('Pairing did not finish. Ask for a new code.')
    })
    return them
  } finally {
    closeQuietly(conn)
    await ep.close().catch(() => {})
  }
}

export { SecretKey }
