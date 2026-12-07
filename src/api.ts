/**
 * A small kosa8 Cloud client: only the calls this plugin needs, on fetch.
 * API reference: https://docs.kosa8.com (OpenAPI at https://api.kosa8.com/openapi.json).
 */

export const DEFAULT_BASE_URL = 'https://api.kosa8.com'

export type Egress = { internet: boolean; allow?: string[]; presets?: string[]; deny?: string[] }

export type CreateOptions = {
  template?: string
  size?: string
  /** Seconds until the timeout fires. */
  ttlS: number
  env?: Record<string, string>
}

export type ExecResult = { exit: number | null; stdout: string; stderr: string; timedOut: boolean }

export class Kosa8ApiError extends Error {
  status: number
  code?: string
  retryAfterS?: number
  constructor(message: string, status: number, code?: string, retryAfterS?: number) {
    super(message)
    this.name = 'Kosa8ApiError'
    this.status = status
    this.code = code
    this.retryAfterS = retryAfterS
  }
}

type FetchLike = typeof fetch

export class Kosa8Api {
  private key: string
  private base: string
  private fetchImpl: FetchLike
  private sleep: (ms: number) => Promise<void>

  constructor(opts: { apiKey: string; baseUrl?: string; fetch?: FetchLike; sleep?: (ms: number) => Promise<void> }) {
    if (!opts.apiKey) throw new Error('opencode-kosa8: KOSA8_API_KEY is not set. Create a key at https://app.kosa8.com (Keys) and export it before starting opencode.')
    this.key = opts.apiKey
    this.base = (opts.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, '')
    this.fetchImpl = opts.fetch || fetch
    this.sleep = opts.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)))
  }

  /** One request. 503 no_capacity and 429 are retried (Retry-After, at most 3 tries). */
  private async req(method: string, path: string, init: { json?: unknown; body?: Uint8Array; accept?: string; signal?: AbortSignal } = {}): Promise<Response> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.key}`,
      Accept: init.accept || 'application/json',
      'User-Agent': 'opencode-kosa8',
    }
    let body: BodyInit | undefined
    if (init.json !== undefined) {
      headers['Content-Type'] = 'application/json'
      body = JSON.stringify(init.json)
    } else if (init.body !== undefined) {
      headers['Content-Type'] = 'application/octet-stream'
      body = init.body as unknown as BodyInit
    }
    for (let attempt = 1; ; attempt++) {
      const r = await this.fetchImpl(this.base + path, { method, headers, body, signal: init.signal })
      if (r.ok) return r
      const err = await toError(r)
      if ((r.status === 503 || r.status === 429) && attempt < 3) {
        await this.sleep(Math.min(err.retryAfterS ?? 2, 20) * 1000)
        continue
      }
      throw err
    }
  }

  async create(o: CreateOptions): Promise<{ id: string }> {
    const body: Record<string, unknown> = { ttl_s: o.ttlS, on_timeout: 'delete' }
    if (o.template) body.template = o.template
    if (o.size) body.size = o.size
    if (o.env && Object.keys(o.env).length) body.env = o.env
    const r = await this.req('POST', '/v1/sandboxes', { json: body })
    const j = (await r.json()) as { sandbox?: { id?: string }; id?: string }
    const id = j.sandbox?.id || j.id
    if (!id) throw new Kosa8ApiError('kosa8 Cloud answered without a sandbox id', r.status)
    return { id }
  }

  /** Push the timeout out again (the sandbox is deleted when it fires). */
  async renew(id: string, ttlS: number): Promise<void> {
    await this.req('PATCH', `/v1/sandboxes/${enc(id)}`, { json: { ttl_s: ttlS, on_timeout: 'delete' } })
  }

  async setEgress(id: string, e: Egress): Promise<Egress> {
    await this.req('PUT', `/v1/sandboxes/${enc(id)}/egress`, { json: e })
    const r = await this.req('GET', `/v1/sandboxes/${enc(id)}/egress`)
    const j = (await r.json()) as { egress?: Egress } & Egress
    return j.egress || j
  }

  async delete(id: string): Promise<void> {
    try {
      await this.req('DELETE', `/v1/sandboxes/${enc(id)}`)
    } catch (e) {
      if (e instanceof Kosa8ApiError && e.status === 404) return
      throw e
    }
  }

  async putFile(id: string, path: string, data: Uint8Array | string, signal?: AbortSignal): Promise<void> {
    const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data
    await this.req('PUT', `/v1/sandboxes/${enc(id)}/files?path=${encodeURIComponent(path)}`, { body: bytes, accept: 'application/json', signal })
  }

  /** The file's bytes, or null when it does not exist. */
  async getFile(id: string, path: string, signal?: AbortSignal): Promise<Uint8Array | null> {
    try {
      const r = await this.req('GET', `/v1/sandboxes/${enc(id)}/files?path=${encodeURIComponent(path)}`, { accept: 'application/octet-stream, application/json', signal })
      return new Uint8Array(await r.arrayBuffer())
    } catch (e) {
      if (e instanceof Kosa8ApiError && e.status === 404) return null
      throw e
    }
  }

  /**
   * Run a command, streamed (NDJSON frames), so it is not held to the 90 s
   * limit of a buffered exec. A command past timeoutS comes back with
   * timedOut true and the output it printed.
   */
  async exec(id: string, cmd: string[], o: { timeoutS?: number; env?: Record<string, string>; signal?: AbortSignal } = {}): Promise<ExecResult> {
    const body: Record<string, unknown> = { cmd, stream: true }
    if (o.timeoutS) body.timeout_s = Math.max(1, Math.round(o.timeoutS))
    if (o.env && Object.keys(o.env).length) body.env = Object.entries(o.env).map(([k, v]) => `${k}=${v}`)
    let r: Response
    try {
      r = await this.req('POST', `/v1/sandboxes/${enc(id)}/exec`, { json: body, accept: 'application/x-ndjson, application/json', signal: o.signal })
    } catch (e) {
      if (e instanceof Kosa8ApiError && e.code === 'exec_timeout') return { exit: null, stdout: '', stderr: e.message, timedOut: true }
      throw e
    }
    const ct = r.headers.get('content-type') || ''
    if (!ct.includes('ndjson')) {
      const j = (await r.json()) as { exit?: number; stdout?: string; stderr?: string }
      return { exit: j.exit ?? null, stdout: j.stdout || '', stderr: j.stderr || '', timedOut: false }
    }
    return readStream(r, o.signal)
  }
}

export async function readStream(r: Response, signal?: AbortSignal): Promise<ExecResult> {
  const out = { stdout: '', stderr: '' }
  const dec = { stdout: new TextDecoder(), stderr: new TextDecoder() }
  const lines = new TextDecoder()
  let buf = ''
  let done: Record<string, unknown> | null = null
  const frame = (line: string) => {
    let f: Record<string, unknown>
    try {
      f = JSON.parse(line)
    } catch {
      throw new Kosa8ApiError(`kosa8 Cloud sent a stream line that is not JSON: ${line.slice(0, 200)}`, 502)
    }
    if (!f || typeof f !== 'object') return
    if (f.done) {
      done = f
      return
    }
    const s = f.stream
    if ((s === 'stdout' || s === 'stderr') && typeof f.data === 'string' && f.data) {
      out[s] += dec[s].decode(b64(f.data), { stream: true })
    }
  }
  const reader = r.body!.getReader()
  try {
    while (!done) {
      if (signal?.aborted) throw new Error('aborted')
      const c = await reader.read()
      if (c.done) break
      buf += lines.decode(c.value, { stream: true })
      let i: number
      while (!done && (i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim()
        buf = buf.slice(i + 1)
        if (line) frame(line)
      }
    }
    if (!done && buf.trim()) frame(buf.trim())
  } finally {
    reader.cancel().catch(() => {})
  }
  out.stdout += dec.stdout.decode()
  out.stderr += dec.stderr.decode()
  if (!done) throw new Kosa8ApiError('the exec stream ended before the command finished', 502, 'stream_broken')
  const d = done as Record<string, unknown>
  const timedOut = d.code === 'exec_timeout'
  if (d.error && !timedOut) throw new Kosa8ApiError(String(d.error), 500, typeof d.code === 'string' ? d.code : undefined)
  return { exit: Number.isInteger(d.exit) ? (d.exit as number) : null, ...out, timedOut }
}

async function toError(r: Response): Promise<Kosa8ApiError> {
  let msg = `kosa8 Cloud answered ${r.status}`
  let code: string | undefined
  try {
    const j = (await r.json()) as Record<string, unknown>
    const e = (j.error && typeof j.error === 'object' ? j.error : j) as Record<string, unknown>
    code = typeof e.code === 'string' ? e.code : typeof j.code === 'string' ? (j.code as string) : undefined
    // 402 plan_* answers carry a message written for the agent to relay as is.
    const m = j.agent_message || e.agent_message || e.message || (typeof j.error === 'string' ? j.error : undefined)
    if (m) msg = `${msg}: ${String(m)}`
    if (j.upgrade_url) msg += ` (${String(j.upgrade_url)})`
  } catch {
    /* not JSON */
  }
  const ra = Number(r.headers.get('retry-after'))
  return new Kosa8ApiError(msg, r.status, code, Number.isFinite(ra) && ra > 0 ? ra : undefined)
}

function enc(s: string): string {
  return encodeURIComponent(s)
}

function b64(s: string): Uint8Array {
  const bin = atob(s)
  const u = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i)
  return u
}
