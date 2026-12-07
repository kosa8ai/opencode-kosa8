import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as path from 'node:path'
import plugin, { Kosa8Plugin } from '../src/index.ts'
import { Kosa8Api, Kosa8ApiError } from '../src/api.ts'
import { fakeKosa8, tmpProject, fakeCtx } from './fake.ts'

import { spawnSync } from 'node:child_process'
const require_git = (d: string) => spawnSync('git', ['-C', d, 'init', '-q'])

let fake: ReturnType<typeof fakeKosa8>
beforeEach(() => {
  fake = fakeKosa8()
  globalThis.fetch = fake.fetch
  process.env.KOSA8_API_KEY = 'test-key'
  delete process.env.OPENCODE_KOSA8_DISABLE
})

const sessions: Record<string, string> = { ses_child: 'ses_1' }
const client = {
  app: { log: async () => {} },
  session: { get: async ({ path: p }: any) => ({ data: { id: p.id, parentID: sessions[p.id] } }) },
}

async function load(files: Record<string, string>, options: any = {}) {
  const dir = tmpProject(files)
  const hooks = await Kosa8Plugin({ client, worktree: dir, directory: dir } as any, options)
  return { dir, hooks, tools: hooks.tool as any }
}

test('default export is the OpenCode 1.x module shape', () => {
  assert.equal(plugin.id, 'opencode-kosa8')
  assert.equal(plugin.server, Kosa8Plugin)
})

test('no API key: the plugin turns itself off', async () => {
  delete process.env.KOSA8_API_KEY
  const { hooks } = await load({})
  assert.deepEqual(hooks, {})
})

test('first tool call creates a sandbox with on_timeout delete, locks egress and copies the project (not secrets)', async () => {
  const { dir, tools } = await load({ 'a.txt': 'hello\n', 'src/b.ts': 'export const b = 1\n', '.env': 'SECRET=1' }, { allow: ['api.example.com'] })
  const out = await tools.bash.execute({ command: 'cat a.txt; ls -a; test -f .env && echo LEAK || echo no-env' }, fakeCtx())
  assert.match(out.output, /hello/)
  assert.match(out.output, /src/)
  assert.match(out.output, /no-env/)
  const create = fake.calls.find((c) => c.method === 'POST' && c.path === '/v1/sandboxes')!
  assert.equal(create.body.on_timeout, 'delete')
  assert.equal(create.body.ttl_s, 1800)
  assert.equal(create.body.template, 'universal-2x4')
  const eg = fake.calls.find((c) => c.method === 'PUT' && c.path.endsWith('/egress'))!
  assert.deepEqual(eg.body, { internet: false, presets: ['npm', 'pypi', 'github'], allow: ['api.example.com'] })
  assert.ok(dir)
})

test('egress open leaves the network alone', async () => {
  const { tools } = await load({ 'a.txt': 'x' }, { egress: 'open' })
  await tools.bash.execute({ command: 'true' }, fakeCtx())
  assert.equal(fake.calls.some((c) => c.path.endsWith('/egress')), false)
})

test('one sandbox per root session; subagent sessions share it', async () => {
  const { tools } = await load({ 'a.txt': 'x' })
  await tools.bash.execute({ command: 'true' }, fakeCtx('ses_1'))
  await tools.bash.execute({ command: 'true' }, fakeCtx('ses_child'))
  assert.equal(fake.calls.filter((c) => c.method === 'POST' && c.path === '/v1/sandboxes').length, 1)
  await tools.bash.execute({ command: 'true' }, fakeCtx('ses_2'))
  assert.equal(fake.calls.filter((c) => c.method === 'POST' && c.path === '/v1/sandboxes').length, 2)
})

test('bash reports exit codes, workdir and asks permission', async () => {
  const { dir, tools } = await load({ 'sub/f.txt': 'in-sub' })
  const asks: any[] = []
  const r = await tools.bash.execute({ command: 'cat f.txt; exit 3', workdir: path.join(dir, 'sub') }, fakeCtx('ses_1', asks))
  assert.match(r.output, /in-sub/)
  assert.match(r.output, /exit code 3/)
  assert.equal(r.metadata.exit, 3)
  assert.equal(asks[0].permission, 'bash')
})

test('read, write, edit, glob, grep, list work on the sandbox copy only', async () => {
  const { dir, tools } = await load({ 'src/a.ts': 'const x = 1\nconst y = 2\n' })
  const ctx = fakeCtx()
  const r = await tools.read.execute({ filePath: path.join(dir, 'src/a.ts') }, ctx)
  assert.match(r.output, /1\tconst x = 1/)
  await tools.edit.execute({ filePath: 'src/a.ts', oldString: 'const x = 1', newString: 'const x = 42' }, ctx)
  await tools.write.execute({ filePath: path.join(dir, 'new/dir/c.ts'), content: 'export {}\n' }, ctx)
  assert.equal(fs.readFileSync(path.join(dir, 'src/a.ts'), 'utf8'), 'const x = 1\nconst y = 2\n') // local untouched
  assert.equal(fs.existsSync(path.join(dir, 'new/dir/c.ts')), false)
  assert.match((await tools.read.execute({ filePath: 'src/a.ts', offset: 1, limit: 1 }, ctx)).output, /const x = 42[\s\S]*offset 2/)
  const g = await tools.glob.execute({ pattern: '**/*.ts' }, ctx)
  assert.match(g.output, /\/workspace\/src\/a.ts/)
  assert.match(g.output, /\/workspace\/new\/dir\/c.ts/)
  const gr = await tools.grep.execute({ pattern: 'x = [0-9]+', include: '*.ts' }, ctx)
  assert.match(gr.output, /a.ts:1:const x = 42/)
  assert.match((await tools.list.execute({}, ctx)).output, /src/)
})

test('edit refuses ambiguous or missing text', async () => {
  const { tools } = await load({ 'a.txt': 'x x' })
  await assert.rejects(tools.edit.execute({ filePath: 'a.txt', oldString: 'x', newString: 'y' }, fakeCtx()), /occurs 2 times/)
  await assert.rejects(tools.edit.execute({ filePath: 'a.txt', oldString: 'z', newString: 'y' }, fakeCtx()), /not found/)
  await tools.edit.execute({ filePath: 'a.txt', oldString: 'x', newString: '$&y', replaceAll: true }, fakeCtx())
  assert.match((await tools.read.execute({ filePath: 'a.txt' }, fakeCtx())).output, /\$&y \$&y/)
})

test('kosa8_changes and kosa8_pull copy changed files back, ask first, and never delete locally', async () => {
  const { dir, tools } = await load({ 'keep.txt': 'same', 'mod.txt': 'old', 'gone.txt': 'bye' })
  const ctx = fakeCtx()
  await tools.bash.execute({ command: 'echo new > mod.txt; mkdir -p d; echo hi > d/added.txt; rm gone.txt; echo S=1 > .env' }, ctx)
  const ch = await tools.kosa8_changes.execute({}, ctx)
  assert.match(ch.output, /Added \(1\):\nd\/added.txt/)
  assert.match(ch.output, /Changed \(1\):\nmod.txt/)
  assert.match(ch.output, /Removed \(1\):\ngone.txt/)
  assert.doesNotMatch(ch.output, /\.env/)
  const asks: any[] = []
  const p = await tools.kosa8_pull.execute({}, fakeCtx('ses_1', asks))
  assert.deepEqual(asks[0].patterns.sort(), ['d/added.txt', 'mod.txt'])
  assert.match(p.output, /Copied 2 file/)
  assert.equal(fs.readFileSync(path.join(dir, 'mod.txt'), 'utf8'), 'new\n')
  assert.equal(fs.readFileSync(path.join(dir, 'd/added.txt'), 'utf8'), 'hi\n')
  assert.equal(fs.existsSync(path.join(dir, 'gone.txt')), true)
  assert.equal(fs.existsSync(path.join(dir, '.env')), false)
  const again = await tools.kosa8_changes.execute({}, ctx)
  assert.doesNotMatch(again.output, /mod.txt/)
})

test('pull leaves files .gitignore ignores, and caches, in the sandbox', async () => {
  const { dir, tools } = await load({ 'a.py': 'x', '.gitignore': 'dist/\n' })
  require_git(dir)
  const ctx = fakeCtx()
  await tools.bash.execute({ command: 'mkdir -p dist __pycache__ && echo b > dist/out.js && echo c > __pycache__/a.pyc && echo n > new.py' }, ctx)
  const ch = await tools.kosa8_changes.execute({}, ctx)
  assert.match(ch.output, /Added \(1\):\nnew.py/)
  await tools.kosa8_pull.execute({}, ctx)
  assert.equal(fs.existsSync(path.join(dir, 'dist/out.js')), false)
  assert.equal(fs.existsSync(path.join(dir, '__pycache__')), false)
})

test('apply_patch is blocked so local files never change behind the sandbox', async () => {
  const { hooks } = await load({})
  await assert.rejects(hooks['tool.execute.before']!({ tool: 'apply_patch', sessionID: 's', callID: 'c' }, { args: {} }), /kosa8 sandbox/)
  await hooks['tool.execute.before']!({ tool: 'webfetch', sessionID: 's', callID: 'c' }, { args: {} })
})

test('system prompt names the sandbox', async () => {
  const { hooks } = await load({})
  const out = { system: [] as string[] }
  await hooks['experimental.chat.system.transform']!({ model: {} } as any, out)
  assert.match(out.system[0], /\/workspace/)
})

test('session.deleted and dispose delete sandboxes', async () => {
  const { hooks, tools } = await load({ 'a.txt': 'x' })
  await tools.bash.execute({ command: 'true' }, fakeCtx('ses_1'))
  await tools.bash.execute({ command: 'true' }, fakeCtx('ses_2'))
  assert.equal(fake.boxes.size, 2)
  await hooks.event!({ event: { type: 'session.deleted', properties: { info: { id: 'ses_1' } } } } as any)
  assert.equal(fake.boxes.size, 1)
  await hooks.dispose!()
  assert.equal(fake.boxes.size, 0)
})

test('autoPull copies back on session.idle', async () => {
  const { dir, hooks, tools } = await load({ 'a.txt': 'x' }, { autoPull: true })
  await tools.bash.execute({ command: 'echo y > a.txt' }, fakeCtx('ses_1'))
  await hooks.event!({ event: { type: 'session.idle', properties: { sessionID: 'ses_1' } } } as any)
  assert.equal(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8'), 'y\n')
})

test('a failed setup deletes the sandbox it made', async () => {
  const orig = fake.fetch
  globalThis.fetch = (async (u: any, i: any) => (String(u).endsWith('/egress') && i?.method === 'PUT' ? new Response('{"error":{"code":"bad_preset","message":"unknown preset nope"}}', { status: 400 }) : orig(u, i))) as any
  const { Kosa8Plugin: P } = await import('../src/index.ts')
  const dir = tmpProject({ 'a.txt': 'x' })
  const h = await P({ client, worktree: dir, directory: dir } as any, { presets: ['nope'] })
  await assert.rejects((h.tool as any).bash.execute({ command: 'true' }, fakeCtx()), /unknown preset nope/)
  assert.equal(fake.boxes.size, 0)
})

test('API errors carry the agent message; 503 is retried', async () => {
  const f = fakeKosa8({ failCreate: 402 })
  const api = new Kosa8Api({ apiKey: 'test-key', fetch: f.fetch })
  await assert.rejects(api.create({ ttlS: 60 }), (e: any) => e instanceof Kosa8ApiError && e.status === 402 && /5 running sandboxes/.test(e.message) && /billing/.test(e.message))
  const g = fakeKosa8({ noCapacityOnce: true })
  const slept: number[] = []
  const api2 = new Kosa8Api({ apiKey: 'test-key', fetch: g.fetch, sleep: async (ms) => void slept.push(ms) })
  const { id } = await api2.create({ ttlS: 60 })
  assert.match(id, /^sbx_/)
  assert.deepEqual(slept, [1000])
})

test('stream timeouts come back as timedOut with output', async () => {
  const frames = [{ stream: 'stdout', data: Buffer.from('partial').toString('base64') }, { done: true, error: 'ran past 2 s', code: 'exec_timeout' }]
  const f = (async () => new Response(frames.map((x) => JSON.stringify(x)).join('\n'), { headers: { 'content-type': 'application/x-ndjson' } })) as any
  const api = new Kosa8Api({ apiKey: 'k', fetch: f })
  const r = await api.exec('sbx_1', ['sleep', '9'], { timeoutS: 2 })
  assert.equal(r.timedOut, true)
  assert.equal(r.stdout, 'partial')
})

test('a stream with no final frame is an error, not a silent success', async () => {
  const f = (async () => new Response(JSON.stringify({ stream: 'stdout', data: 'eA==' }) + '\n', { headers: { 'content-type': 'application/x-ndjson' } })) as any
  await assert.rejects(new Kosa8Api({ apiKey: 'k', fetch: f }).exec('s', ['x']), /ended before/)
})

test('the key never appears in tool output or errors', async () => {
  const f = fakeKosa8({ failCreate: 402 })
  globalThis.fetch = f.fetch
  const dir = tmpProject({ 'a.txt': 'x' })
  const h = await Kosa8Plugin({ client, worktree: dir, directory: dir } as any, {})
  const err: any = await (h.tool as any).bash.execute({ command: 'true' }, fakeCtx()).catch((e: any) => e)
  assert.doesNotMatch(String(err?.message), /test-key/)
})
