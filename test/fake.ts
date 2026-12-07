/**
 * A fake kosa8 Cloud API for tests: each sandbox is a folder on this machine,
 * and exec runs the command here with /workspace and /tmp mapped into it.
 */
import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

export type Call = { method: string; path: string; body?: any }

export function fakeKosa8(o: { failCreate?: number; noCapacityOnce?: boolean } = {}) {
  const calls: Call[] = []
  const boxes = new Map<string, { dir: string; egress: any; ttl: number; onTimeout: string }>()
  let n = 0
  let capacityFailed = false
  const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })

  const map = (dir: string, p: string) => path.join(dir, p)
  const mapArg = (dir: string, s: string) => s.replace(/(^|[^\w.])\/(workspace|tmp)(?=\b)/g, (_m, pre, w) => `${pre}${dir}/${w}`)

  const fetchImpl = async (url: string | URL | Request, init: RequestInit = {}) => {
    const u = new URL(String(url))
    const method = (init.method || 'GET').toUpperCase()
    let body: any
    if (typeof init.body === 'string') body = JSON.parse(init.body)
    else if (init.body) body = init.body
    calls.push({ method, path: u.pathname + u.search, body })
    const auth = new Headers(init.headers as HeadersInit).get('authorization')
    if (auth !== 'Bearer test-key') return json(401, { error: { code: 'unauthorized', message: 'bad key' } })

    const parts = u.pathname.split('/').filter(Boolean) // v1 sandboxes id ...
    if (method === 'POST' && u.pathname === '/v1/sandboxes') {
      if (o.noCapacityOnce && !capacityFailed) {
        capacityFailed = true
        return json(503, { error: { code: 'no_capacity', message: 'busy' } }, { 'retry-after': '1' })
      }
      if (o.failCreate) return json(o.failCreate, { error: { code: 'plan_limit' }, agent_message: 'Your plan allows 5 running sandboxes.', upgrade_url: 'https://app.kosa8.com/billing' })
      const id = `sbx_${++n}`
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'k8fake-'))
      fs.mkdirSync(path.join(dir, 'tmp'))
      boxes.set(id, { dir, egress: null, ttl: body.ttl_s, onTimeout: body.on_timeout })
      return json(201, { sandbox: { id, timeout: { action: body.on_timeout } } })
    }
    const box = boxes.get(parts[2])
    if (!box) return json(404, { error: { code: 'not_found', message: 'no such sandbox' } })
    const sub = parts.slice(3).join('/')
    if (sub === '' && method === 'DELETE') {
      boxes.delete(parts[2])
      fs.rmSync(box.dir, { recursive: true, force: true })
      return json(200, { deleted: true })
    }
    if (sub === '' && method === 'PATCH') {
      box.ttl = body.ttl_s
      return json(200, { sandbox: { id: parts[2] } })
    }
    if (sub === 'egress' && method === 'PUT') {
      box.egress = body
      return json(200, { ok: true })
    }
    if (sub === 'egress' && method === 'GET') return json(200, { egress: box.egress })
    if (sub === 'files') {
      const p = map(box.dir, u.searchParams.get('path')!)
      if (method === 'PUT') {
        if (!fs.existsSync(path.dirname(p))) return json(404, { error: { code: 'not_found', message: 'no folder' } })
        fs.writeFileSync(p, Buffer.from(body as Uint8Array))
        return json(200, { ok: true })
      }
      if (!fs.existsSync(p)) return json(404, { error: { code: 'not_found', message: 'no file' } })
      return new Response(fs.readFileSync(p), { status: 200, headers: { 'content-type': 'application/octet-stream' } })
    }
    if (sub === 'exec' && method === 'POST') {
      const cmd: string[] = body.cmd.map((a: string) => mapArg(box.dir, a))
      fs.mkdirSync(path.join(box.dir, 'workspace'), { recursive: true })
      const r = spawnSync(cmd[0], cmd.slice(1), { cwd: box.dir, timeout: (body.timeout_s || 90) * 1000 })
      const frames: string[] = []
      if (r.stdout?.length) frames.push(JSON.stringify({ stream: 'stdout', data: r.stdout.toString('base64') }))
      frames.push(JSON.stringify({ stream: 'stderr', data: '' })) // heartbeat
      if (r.stderr?.length) frames.push(JSON.stringify({ stream: 'stderr', data: r.stderr.toString('base64') }))
      if (r.error && (r.error as any).code === 'ETIMEDOUT') frames.push(JSON.stringify({ done: true, error: 'timed out', code: 'exec_timeout' }))
      else frames.push(JSON.stringify({ done: true, exit: r.status }))
      return new Response(frames.join('\n') + '\n', { status: 200, headers: { 'content-type': 'application/x-ndjson' } })
    }
    return json(404, { error: { code: 'no_route', message: `${method} ${u.pathname}` } })
  }
  return { fetch: fetchImpl as unknown as typeof fetch, calls, boxes }
}

export function tmpProject(files: Record<string, string>): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'k8proj-')))
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true })
    fs.writeFileSync(path.join(dir, rel), text)
  }
  return dir
}

export function fakeCtx(sessionID = 'ses_1', asks: any[] = []) {
  return {
    sessionID,
    messageID: 'msg_1',
    agent: 'build',
    directory: '',
    worktree: '',
    abort: new AbortController().signal,
    metadata() {},
    async ask(a: any) {
      asks.push(a)
    },
  }
}
