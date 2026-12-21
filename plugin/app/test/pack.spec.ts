import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readFile, readdir, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { collect, pack, unpack, blobHeader, exists } from '../pack.ts'
import { idOf, newSecret, signer, verify } from '../keys.ts'
import type { Manifest } from '../types.ts'

const A = newSecret()
const B = newSecret()
const aId = idOf(A)

function head(over: Partial<Manifest> = {}): Omit<Manifest, 'v' | 'files'> {
  return {
    id: 'abc123def0',
    kind: 'pass',
    from: { name: 'Alex', id: aId },
    to: { name: 'Sam', id: idOf(B) },
    created: '2026-12-20T00:00:00.000Z',
    direction: 'Workshop the ad scripts',
    mode: 'review',
    keys: [],
    note: 'Read the guidelines first.',
    removed: [],
    ...over,
  }
}

async function project() {
  const root = await mkdtemp(join(tmpdir(), 'pass-src-'))
  await mkdir(join(root, 'marketing/ads'), { recursive: true })
  await writeFile(join(root, 'marketing/guidelines.md'), '# Rules\nShort hooks.\n')
  await writeFile(join(root, 'marketing/ads/one.md'), 'Script one\n')
  await writeFile(join(root, 'marketing/ads/clip.bin'), Buffer.from([0, 1, 2, 255, 0, 9]))
  return root
}

/** A package written by hand, signed by `key`, so a hostile one can be made. */
async function craft(manifest: Manifest, bodies: Buffer[], key = A): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'pass-craft-'))
  const m = JSON.stringify(manifest)
  const line = JSON.stringify({ v: 1, m, sig: signer(key)(Buffer.from(m)) }) + '\n'
  const file = join(dir, 'x.pass')
  await writeFile(file, Buffer.concat([Buffer.from(line), ...bodies]))
  return file
}

function entry(path: string, body: Buffer) {
  return {
    path,
    role: 'work' as const,
    size: body.length,
    sha256: createHash('sha256').update(body).digest('hex'),
    blob: createHash('sha1').update(blobHeader(body.length)).update(body).digest('hex'),
  }
}

test('round trip keeps every byte, and each blob id matches git', async () => {
  const root = await project()
  const { files } = await collect(root, [
    { path: 'marketing/guidelines.md', role: 'read' },
    { path: 'marketing/ads', role: 'work' },
  ])
  const out = join(root, '..', `out-${Date.now()}.pass`)
  const { manifest } = await pack(root, head(), files, out, signer(A))
  assert.deepEqual(
    manifest.files.map(f => [f.path, f.role]),
    [
      ['marketing/ads/clip.bin', 'work'],
      ['marketing/ads/one.md', 'work'],
      ['marketing/guidelines.md', 'read'],
    ],
  )
  const into = join(root, '..', `in-${Date.now()}`)
  await unpack(out, into, verify)
  for (const f of manifest.files) {
    assert.deepEqual(await readFile(join(into, f.path)), await readFile(join(root, f.path)))
  }
})

test('the blob id matches git hash-object', async () => {
  const { execFileSync } = await import('node:child_process')
  const root = await project()
  const out = join(root, 'o.pass')
  const { manifest } = await pack(root, head(), [{ path: 'marketing/ads/one.md', role: 'work' }], out, signer(A))
  const git = execFileSync('git', ['hash-object', join(root, 'marketing/ads/one.md')]).toString().trim()
  assert.equal(manifest.files[0].blob, git)
})

for (const [label, path] of [
  ['climbing out', '../x'],
  ['absolute', '/etc/x'],
  ['inside .pass', '.pass/manifest.json'],
  ['inside .git', 'a/.git/config'],
  ['a key file', 'web/.env.local'],
  ['backslash', 'a\\b'],
] as const) {
  test(`a package naming ${label} (${path}) is refused whole, nothing written`, async () => {
    const good = Buffer.from('fine')
    const evil = Buffer.from('evil')
    const m: Manifest = { v: 1, ...head(), files: [entry('ok.txt', good), entry(path, evil)] }
    const file = await craft(m, [good, evil])
    const into = join(tmpdir(), `pass-in-${Date.now()}-${Math.random()}`)
    await assert.rejects(unpack(file, into, verify), /Refused/)
    assert.equal(await exists(into), false)
  })
}

test('the same path twice, even in another case, is refused', async () => {
  const x = Buffer.from('x')
  for (const pair of [
    ['a.txt', 'a.txt'],
    ['A.txt', 'a.txt'],
  ]) {
    const m: Manifest = { v: 1, ...head(), files: [entry(pair[0], x), entry(pair[1], x)] }
    await assert.rejects(unpack(await craft(m, [x, x]), join(tmpdir(), `p-${Math.random()}`), verify), /twice/)
  }
})

test('a file that is also a folder of another file is refused', async () => {
  const x = Buffer.from('x')
  const m: Manifest = { v: 1, ...head(), files: [entry('a', x), entry('a/b', x)] }
  await assert.rejects(unpack(await craft(m, [x, x]), null, verify), /under a file/)
})

test('a link is never followed when collecting, in or out of the project', async () => {
  const root = await project()
  const outside = await mkdtemp(join(tmpdir(), 'pass-outside-'))
  await writeFile(join(outside, 'secret.txt'), 'outside')
  await symlink(outside, join(root, 'marketing/escape'))
  await symlink(join(root, 'marketing/guidelines.md'), join(root, 'marketing/ads/alias.md'))
  const { files, leftOut } = await collect(root, [
    { path: 'marketing', role: 'work' },
    { path: 'marketing/escape/secret.txt', role: 'work' },
    { path: '../x', role: 'work' },
  ])
  assert.ok(!files.some(f => f.path.includes('escape') || f.path.includes('alias')))
  assert.deepEqual(
    leftOut.map(l => l.path).sort(),
    ['../x', 'marketing/ads/alias.md', 'marketing/escape', 'marketing/escape/secret.txt'].sort(),
  )
})

test('a changed byte is refused, and so is a package of the wrong size', async () => {
  const root = await project()
  const out = join(root, 'o.pass')
  await pack(root, head(), [{ path: 'marketing/ads/one.md', role: 'work' }], out, signer(A))
  const bytes = await readFile(out)
  const flipped = Buffer.from(bytes)
  flipped[flipped.length - 2] ^= 1
  await writeFile(out + '.flip', flipped)
  await assert.rejects(unpack(out + '.flip', null, verify), /does not match its hash/)
  await writeFile(out + '.long', Buffer.concat([bytes, Buffer.from('more')]))
  await assert.rejects(unpack(out + '.long', null, verify), /size/)
  await writeFile(out + '.short', bytes.subarray(0, bytes.length - 3))
  await assert.rejects(unpack(out + '.short', null, verify), /size/)
})

test('a package signed by someone other than its sender is refused', async () => {
  const x = Buffer.from('x')
  const m: Manifest = { v: 1, ...head(), files: [entry('a.txt', x)] }
  await assert.rejects(unpack(await craft(m, [x], B), null, verify), /signature/)
  // and a changed manifest no longer matches its signature
  const good = await readFile(await craft(m, [x], A), 'utf8')
  const forged = good.replace('Workshop the ad scripts', 'Delete everything now!!')
  const dir = await mkdtemp(join(tmpdir(), 'pass-forge-'))
  await writeFile(join(dir, 'f.pass'), forged)
  await assert.rejects(unpack(join(dir, 'f.pass'), null, verify), /signature/)
})

test('key files and keys in code are kept out, and no value is shown', async () => {
  const root = await project()
  const VALUE = 'zq8RkT3vLm2Pw9Xn4Yb7Hc5Jd6Fg1Ks0'
  await writeFile(join(root, 'marketing/.env.local'), `ELEVEN=${VALUE}\n`)
  await chmod(join(root, 'marketing/.env.local'), 0o000) // opening it would throw
  await writeFile(join(root, 'marketing/ads/deploy.pem'), 'x')
  await writeFile(
    join(root, 'marketing/ads/notes.md'),
    `fine\nalso fine\n-----BEGIN OPENSSH PRIVATE KEY-----\n${VALUE}\n`,
  )
  await writeFile(join(root, 'marketing/ads/config.ts'), `const apiKey = "${VALUE}"\n`)
  const { files, leftOut } = await collect(root, [
    { path: 'marketing', role: 'work' },
    { path: 'marketing/.env.local', role: 'work' },
  ])
  const out = join(root, 'o.pass')
  const packed = await pack(root, head(), files, out, signer(A))
  const all = [...leftOut, ...packed.leftOut]
  const by = Object.fromEntries(all.map(l => [l.path, l.reason]))
  assert.match(by['marketing/.env.local'], /key file/)
  assert.match(by['marketing/ads/deploy.pem'], /key file/)
  assert.equal(by['marketing/ads/notes.md'], 'line 3 looks like a private key')
  assert.equal(by['marketing/ads/config.ts'], 'line 1 looks like a key written into the code')
  assert.ok(!JSON.stringify(all).includes(VALUE))
  assert.ok(!(await readFile(out)).includes(VALUE))
  assert.ok(!packed.manifest.files.some(f => /env|pem|notes|config/.test(f.path)))
  await chmod(join(root, 'marketing/.env.local'), 0o600)
})

test('a note over 500 words is refused, at packing and at unpacking', async () => {
  const root = await project()
  const long = Array.from({ length: 501 }, () => 'word').join(' ')
  await assert.rejects(pack(root, head({ note: long }), [], join(root, 'o.pass'), signer(A)), /501 words/)
  const m: Manifest = { v: 1, ...head({ note: long }), files: [] }
  await assert.rejects(unpack(await craft(m, []), null, verify), /500 words/)
})

test('what was packed stays as it was when the source changes after', async () => {
  const root = await project()
  const out = join(root, 'o.pass')
  await pack(root, head(), [{ path: 'marketing/ads/one.md', role: 'work' }], out, signer(A))
  await writeFile(join(root, 'marketing/ads/one.md'), 'changed after the card\n')
  const into = join(root, 'in')
  await unpack(out, into, verify)
  assert.equal(await readFile(join(into, 'marketing/ads/one.md'), 'utf8'), 'Script one\n')
  assert.deepEqual(await readdir(root).then(l => l.filter(n => n.includes('unpacking'))), [])
})

test('paths a pass may never write, whatever their case', async () => {
  const { checkPath, checkManifest } = await import('../pack.ts')
  for (const p of ['.GIT/config', '.Git/hooks/x', 'a/.git./HEAD', '.PASS/x', '.claude/settings.json', '.Claude/settings.local.json', 'CLAUDE.md', 'sub/claude.local.md', 'AGENTS.md', '.mcp.json', '.gitattributes', '.envrc', 'prod.tfvars', '../x', '/etc/x', 'a\\b']) {
    assert.ok(checkPath(p), `${p} should be refused`)
  }
  for (const p of ['scripts/hook.md', 'docs/claude-notes.md', 'git/readme.md', 'a.b/c']) assert.equal(checkPath(p), null, p)
  const m = { v: 1, ...head(), files: [] } as unknown as Manifest
  assert.throws(() => checkManifest({ ...m, kind: 'return', parent: '../../Passes/x' } as Manifest), /bad parent id/)
  assert.throws(() => checkManifest({ ...m, note: 'x'.repeat(9000) } as Manifest), /note/)
  assert.throws(() => checkManifest({ ...m, direction: 'd'.repeat(201) } as Manifest), /direction/)
})

test('a password inside an address is a key, named by its line only', async () => {
  const { findSecret } = await import('../secrets.ts')
  const why = findSecret('db.ts', Buffer.from('const a = 1\nconst url = "postgres://app:hunter2pw@db.example.com/x"\n'))
  assert.equal(why, 'line 2 looks like a password inside an address')
  assert.equal(findSecret('links.md', Buffer.from('see https://example.com/a and mailto:x@y.z\n')), null)
})
