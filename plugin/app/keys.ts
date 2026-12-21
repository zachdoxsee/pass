// The device key: one ed25519 key per Mac, the same key Iroh connects with,
// so the id people pair with is the id that signs every pass.

import iroh from '@number0/iroh'
import type { Sign, Verify } from './pack.ts'

const { SecretKey, EndpointId, Signature } = iroh

export function newSecret(): string {
  return Buffer.from(SecretKey.generate().toBytes()).toString('hex')
}

export function idOf(secretHex: string): string {
  return SecretKey.fromBytes(Array.from(Buffer.from(secretHex, 'hex'))).public().toString()
}

export function signer(secretHex: string): Sign {
  const key = SecretKey.fromBytes(Array.from(Buffer.from(secretHex, 'hex')))
  return msg => Buffer.from(key.sign(Array.from(msg)).toBytes()).toString('hex')
}

export const verify: Verify = (id, msg, sig) => {
  try {
    if (!/^[0-9a-f]{128}$/.test(sig)) return false
    EndpointId.fromString(id).verify(Array.from(msg), Signature.fromBytes(Array.from(Buffer.from(sig, 'hex'))))
    return true
  } catch {
    return false
  }
}
