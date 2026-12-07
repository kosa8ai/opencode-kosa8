/**
 * Live check against kosa8 Cloud. Needs KOSA8_API_KEY. Creates one sandbox
 * and deletes it at the end.   node scripts/live-smoke.ts
 */
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { Kosa8Plugin } from '../src/index.ts'

const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'k8live-')))
fs.writeFileSync(path.join(dir, 'hello.py'), 'print("hello from", __import__("platform").node())\n')
fs.writeFileSync(path.join(dir, '.env'), 'SECRET=do-not-copy\n')
fs.mkdirSync(path.join(dir, 'src'))
fs.writeFileSync(path.join(dir, 'src/util.js'), 'export const add = (a, b) => a + b\n')

const client = { app: { log: async ({ body }: any) => console.log(`  [log ${body.level}] ${body.message}`) }, session: { get: async () => ({ data: {} }) } }
const h = await Kosa8Plugin({ client, worktree: dir, directory: dir } as any, {})
const t = h.tool as any
const ctx = { sessionID: 'ses_live', messageID: 'm', agent: 'build', directory: dir, worktree: dir, abort: new AbortController().signal, metadata() {}, async ask() {} }
const step = async (name: string, f: () => Promise<any>) => {
  const s = Date.now()
  const r = await f()
  console.log(`ok  ${name} (${Date.now() - s} ms)`)
  return r
}
let sandboxId = ''
try {
  const r1 = await step('bash: first call creates sandbox + copies project', () => t.bash.execute({ command: 'python3 hello.py && uname -sm && ls -a && (test -f .env && echo LEAK || echo no-env)' }, ctx))
  assert.match(r1.output, /hello from/)
  assert.match(r1.output, /no-env/)
  const ch0 = await t.kosa8_changes.execute({}, ctx)
  sandboxId = /Sandbox (\S+)/.exec(ch0.output)![1]
  const eg = await step('egress: example.com blocked, registry.npmjs.org open', () =>
    t.bash.execute({ command: 'curl -sS -m 10 -o /dev/null -w "%{http_code}\\n" https://example.com; echo "--"; curl -sS -m 15 -o /dev/null -w "%{http_code}\\n" https://registry.npmjs.org/' }, ctx))
  const [blocked, open] = eg.output.split('--')
  assert.doesNotMatch(blocked, /^200/m, 'example.com should be blocked')
  assert.match(open, /200/)
  await step('edit + write + read', async () => {
    await t.edit.execute({ filePath: path.join(dir, 'src/util.js'), oldString: 'a + b', newString: 'Number(a) + Number(b)' }, ctx)
    await t.write.execute({ filePath: path.join(dir, 'test/util.test.mjs'), content: "import { add } from '../src/util.js'\nif (add('2', 3) !== 5) throw new Error('bad')\nconsole.log('util ok')\n" }, ctx)
    const r = await t.read.execute({ filePath: 'src/util.js' }, ctx)
    assert.match(r.output, /Number\(a\)/)
  })
  const run = await step('bash: run the new test in the sandbox', () => t.bash.execute({ command: 'node test/util.test.mjs' }, ctx))
  assert.match(run.output, /util ok/)
  assert.match((await step('glob', () => t.glob.execute({ pattern: '**/*.mjs' }, ctx))).output, /util.test.mjs/)
  assert.match((await step('grep', () => t.grep.execute({ pattern: 'Number\\(', include: '*.js' }, ctx))).output, /util.js:1/)
  const long = await step('bash: 95 s command (past the 90 s buffered limit)', () => t.bash.execute({ command: 'sleep 95; echo done-95', timeout: 150000 }, ctx))
  assert.match(long.output, /done-95/)
  const to = await step('bash: timeout stops a command', () => t.bash.execute({ command: 'echo start; sleep 30', timeout: 3000 }, ctx))
  assert.match(to.output, /stopped/)
  assert.equal(fs.readFileSync(path.join(dir, 'src/util.js'), 'utf8'), 'export const add = (a, b) => a + b\n')
  const ch = await step('kosa8_changes', () => t.kosa8_changes.execute({}, ctx))
  assert.match(ch.output, /Added \(1\):\ntest\/util.test.mjs/)
  assert.match(ch.output, /Changed \(1\):\nsrc\/util.js/)
  const p = await step('kosa8_pull', () => t.kosa8_pull.execute({}, ctx))
  assert.match(p.output, /Copied 2/)
  assert.match(fs.readFileSync(path.join(dir, 'src/util.js'), 'utf8'), /Number\(a\)/)
  assert.equal(fs.readFileSync(path.join(dir, '.env'), 'utf8'), 'SECRET=do-not-copy\n')
} finally {
  await step('dispose deletes the sandbox', () => h.dispose!())
}
const r = await fetch(`https://api.kosa8.com/v1/sandboxes/${sandboxId}`, { headers: { Authorization: `Bearer ${process.env.KOSA8_API_KEY}` } })
const j: any = r.status === 200 ? await r.json() : null
console.log(`after dispose: GET sandbox -> ${r.status}${j ? ' state=' + (j.sandbox?.state || j.state) : ''}`)
fs.rmSync(dir, { recursive: true, force: true })
console.log('LIVE SMOKE PASSED')
