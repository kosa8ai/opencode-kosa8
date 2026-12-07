import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { spawnSync } from 'node:child_process'
import { DEFAULT_EXCLUDE, diffManifests, excluded, globToRegExp, listProjectFiles, parseSums, safeWrite, shq, toSandboxPath } from '../src/sync.ts'
import { tmpProject } from './fake.ts'

test('globToRegExp', () => {
  assert.ok(globToRegExp('**/*.ts').test('a/b/c.ts'))
  assert.ok(globToRegExp('**/*.ts').test('c.ts'))
  assert.ok(!globToRegExp('*.ts').test('a/c.ts'))
  assert.ok(globToRegExp('src/*.{ts,js}').test('src/x.js'))
  assert.ok(globToRegExp('a?.md').test('ab.md'))
  assert.ok(!globToRegExp('a.md').test('aXmd'))
})

test('default excludes keep secrets and git out', () => {
  const pats = DEFAULT_EXCLUDE.map(globToRegExp)
  for (const p of ['.env', '.env.local', 'app/.env', 'certs/server.pem', '.git/config', 'node_modules/x/i.js', 'deep/.npmrc', 'home/.ssh/id_ed25519'])
    assert.ok(excluded(p, pats), p)
  for (const p of ['src/env.ts', 'README.md', 'environment.yml', 'keys.ts']) assert.ok(!excluded(p, pats), p)
})

test('listProjectFiles walks a folder and skips excluded files', () => {
  const d = tmpProject({ 'a.ts': '1', 'src/b.ts': '2', '.env': 'SECRET=1', 'node_modules/x/i.js': 'x' })
  assert.deepEqual(listProjectFiles(d, DEFAULT_EXCLUDE), ['a.ts', 'src/b.ts'])
})

test('listProjectFiles uses git ls-files and honours .gitignore', () => {
  const d = tmpProject({ 'a.ts': '1', 'build/out.js': 'x', '.gitignore': 'build/\n' })
  spawnSync('git', ['-C', d, 'init', '-q'])
  assert.deepEqual(listProjectFiles(d, DEFAULT_EXCLUDE), ['.gitignore', 'a.ts'])
})

test('parseSums and diffManifests', () => {
  const h = (c: string) => c.repeat(64)
  const after = parseSums(`${h('a')}  ./x.ts\n${h('c')}  ./new.ts\n${h('d')}  ./dir/with space.ts\n`)
  assert.equal(after.get('dir/with space.ts'), h('d'))
  const before = new Map([['x.ts', h('b')], ['gone.ts', h('e')], ['dir/with space.ts', h('d')]])
  assert.deepEqual(diffManifests(before, after), { changed: ['x.ts'], added: ['new.ts'], removed: ['gone.ts'] })
})

test('safeWrite refuses paths that leave the project', () => {
  const d = tmpProject({ 'a.ts': '1' })
  const outside = tmpProject({})
  fs.symlinkSync(outside, path.join(d, 'link'))
  assert.throws(() => safeWrite(d, '../evil.ts', new Uint8Array([1])))
  assert.throws(() => safeWrite(d, '/etc/x', new Uint8Array([1])))
  assert.throws(() => safeWrite(d, 'link/evil.ts', new Uint8Array([1])), /outside/)
  assert.equal(fs.existsSync(path.join(outside, 'evil.ts')), false)
  safeWrite(d, 'new/dir/ok.ts', new TextEncoder().encode('ok'))
  assert.equal(fs.readFileSync(path.join(d, 'new/dir/ok.ts'), 'utf8'), 'ok')
})

test('toSandboxPath maps local project paths to /workspace', () => {
  assert.equal(toSandboxPath('/home/me/proj/src/a.ts', '/home/me/proj'), '/workspace/src/a.ts')
  assert.equal(toSandboxPath('/home/me/proj', '/home/me/proj'), '/workspace')
  assert.equal(toSandboxPath('src/a.ts', '/home/me/proj'), '/workspace/src/a.ts')
  assert.equal(toSandboxPath(undefined, '/p'), '/workspace')
  assert.equal(toSandboxPath('/tmp/x', '/p'), '/tmp/x')
  assert.equal(toSandboxPath('/home/me/project2/a', '/home/me/proj'), '/home/me/project2/a')
})

test('shq quotes for sh', () => {
  const r = spawnSync('sh', ['-c', `printf %s ${shq("it's $HOME `x`")}`])
  assert.equal(r.stdout.toString(), "it's $HOME `x`")
})
