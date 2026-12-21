// Keys never go in a pass. A file is kept out by its name before it is ever
// opened, or by a line that looks like a key. Reasons name the file and the
// line, never the value.

import { basename } from 'node:path'

const KEY_NAMES: RegExp[] = [
  /^\.env(\..*)?$/i, // .env, .env.local, .env.production ...
  /\.(pem|key|p12|pfx|keystore|jks)$/i,
  /^id_(rsa|dsa|ecdsa|ed25519)$/i,
  /^\.netrc$/i,
  /^credentials(\.json)?$/i,
  /^service[-_]?account.*\.json$/i,
  /^\.npmrc$/i,
  /^\.pypirc$/i,
  /^\.envrc$/i,
  /^\.dev\.vars$/i,
  /\.(tfvars|tfstate)(\.json|\.backup)?$/i,
  /^\.?secrets?(\..*)?$/i,
]

/** A reason when the name alone says it holds keys. The file is not read. */
export function secretByName(path: string): string | null {
  const name = basename(path)
  for (const re of KEY_NAMES) if (re.test(name)) return 'a key file, kept out by its name'
  return null
}

const KEY_LINES: [RegExp, string][] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, 'a private key'],
  [/\bsk-ant-[A-Za-z0-9_-]{20,}/, 'an Anthropic key'],
  [/\bsk-(proj-)?[A-Za-z0-9_-]{32,}/, 'an OpenAI key'],
  [/\b(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}/, 'a GitHub token'],
  [/\bgithub_pat_[A-Za-z0-9_]{40,}/, 'a GitHub token'],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/, 'a Slack token'],
  [/\bAKIA[0-9A-Z]{16}\b/, 'an AWS key'],
  [/\b(sk|rk)_live_[A-Za-z0-9]{20,}/, 'a Stripe live key'],
  [/\bAIza[0-9A-Za-z_-]{35}\b/, 'a Google key'],
  [/\bsbp_[a-f0-9]{40}\b/, 'a Supabase token'],
  [/\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]*c2VydmljZV9yb2xl[A-Za-z0-9_-]*\.[A-Za-z0-9_-]{10,}/, 'a Supabase service key'],
  [/\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@'"]+:[^\s@'"/]{3,}@/i, 'a password inside an address'],
  [
    /\b(api[_-]?key|secret|token|password|passwd|private[_-]?key)\b["']?\s*[:=]\s*["'][A-Za-z0-9_\-+/=.]{20,}["']/i,
    'a key written into the code',
  ],
]

/** A reason when a line looks like a key, naming the line and not the value. */
export function findSecret(path: string, bytes: Buffer): string | null {
  const byName = secretByName(path)
  if (byName) return byName
  if (isBinary(bytes)) return null
  const text = bytes.toString('utf8')
  let line = 1
  let start = 0
  for (let i = 0; i <= text.length; i++) {
    if (i === text.length || text.charCodeAt(i) === 10) {
      const row = text.slice(start, i)
      for (const [re, what] of KEY_LINES) if (re.test(row)) return `line ${line} looks like ${what}`
      line++
      start = i + 1
    }
  }
  return null
}

export function isBinary(bytes: Buffer): boolean {
  const n = Math.min(bytes.length, 8000)
  for (let i = 0; i < n; i++) if (bytes[i] === 0) return true
  return false
}
