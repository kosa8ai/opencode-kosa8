/** One kosa8 sandbox per OpenCode session (subagent sessions share their parent's). */
import { spawnSync } from 'node:child_process'
import { Kosa8Api, type Egress } from './api.ts'
import {
  DEFAULT_EXCLUDE,
  SANDBOX_ROOT,
  diffManifests,
  excluded,
  globToRegExp,
  listProjectFiles,
  packFiles,
  parseSums,
  safeWrite,
  shq,
  type Diff,
  type Manifest,
} from './sync.ts'

export type Kosa8Options = {
  /** kosa8 template (GET /v1/templates). Default universal-2x4 (Ubuntu 24.04, 2 vCPU, 4 GiB). */
  template?: string
  /** vCPU x GiB, e.g. 4x8. Default: the template's. */
  size?: string
  /** Delete the sandbox after this many seconds without a tool call. Default 1800. */
  idleTimeoutS?: number
  /** "locked" (default): only the hosts in presets and allow. "open": the internet. */
  egress?: 'locked' | 'open'
  /** Egress presets kept open when locked (GET /v1/egress/presets). Default npm, pypi, github. */
  presets?: string[]
  /** More hosts kept open when locked: exact names or *.domain. */
  allow?: string[]
  /** More glob patterns never copied to the sandbox nor back. */
  exclude?: string[]
  /** Largest project to copy in, MiB. Default 200. */
  maxSyncMB?: number
  /** Copy changed files back when a session goes idle. Default false: use the kosa8_pull tool. */
  autoPull?: boolean
  /** Environment variables for every command in the sandbox. Never put secrets here that the model should not see. */
  env?: Record<string, string>
  /** API base URL. Default https://api.kosa8.com. */
  baseUrl?: string
}

export type Box = { id: string; manifest: Manifest; egress: Egress | null; renewedAt: number; files: number }

export type Log = (level: 'debug' | 'info' | 'warn' | 'error', message: string, extra?: Record<string, unknown>) => void

export const DEFAULTS = {
  template: 'universal-2x4',
  idleTimeoutS: 1800,
  presets: ['npm', 'pypi', 'github'],
  maxSyncMB: 200,
}

const RENEW_EVERY_MS = 60_000

/** Files kosa8 itself keeps in /workspace: never reported as changes nor pulled. */
const PLATFORM_FILES = [/^\.kosa8(-upload)?$/, /^\.kosa8(-upload)?\//]

export class SandboxManager {
  readonly api: Kosa8Api
  readonly opts: Kosa8Options
  readonly worktree: string
  private boxes = new Map<string, Promise<Box>>()
  private rootOf: (sessionID: string) => Promise<string>
  private log: Log
  private now: () => number
  private excludeRe: RegExp[]

  constructor(a: { api: Kosa8Api; opts: Kosa8Options; worktree: string; rootOf?: (id: string) => Promise<string>; log?: Log; now?: () => number }) {
    this.api = a.api
    this.opts = a.opts
    this.worktree = a.worktree
    this.rootOf = a.rootOf || (async (id) => id)
    this.log = a.log || (() => {})
    this.now = a.now || Date.now
    this.excludeRe = this.exclude().map(globToRegExp)
  }

  exclude(): string[] {
    return [...DEFAULT_EXCLUDE, ...(this.opts.exclude || [])]
  }

  ttl(): number {
    return Math.max(60, this.opts.idleTimeoutS ?? DEFAULTS.idleTimeoutS)
  }

  /** The session's sandbox, created (and the project copied in) on first use. */
  async get(sessionID: string): Promise<Box> {
    const root = await this.rootOf(sessionID)
    let p = this.boxes.get(root)
    if (!p) {
      p = this.start(root)
      this.boxes.set(root, p)
      p.catch(() => this.boxes.delete(root))
    }
    const box = await p
    if (this.now() - box.renewedAt > RENEW_EVERY_MS) {
      box.renewedAt = this.now()
      this.api.renew(box.id, this.ttl()).catch((e) => this.log('warn', `renewing ${box.id} failed: ${e?.message || e}`))
    }
    return box
  }

  has(sessionID: string): boolean {
    return this.boxes.has(sessionID)
  }

  private async start(root: string): Promise<Box> {
    // Read the project first, so a project too big to copy fails before anything is billed.
    const files = listProjectFiles(this.worktree, this.exclude())
    const maxBytes = (this.opts.maxSyncMB ?? DEFAULTS.maxSyncMB) * 1048576
    const pack = files.length ? packFiles(this.worktree, files, maxBytes) : null

    const { id } = await this.api.create({
      template: this.opts.template ?? DEFAULTS.template,
      size: this.opts.size,
      ttlS: this.ttl(),
      env: this.opts.env,
    })
    this.log('info', `created sandbox ${id} for session ${root}`)
    try {
      let egress: Egress | null = null
      if ((this.opts.egress ?? 'locked') === 'locked') {
        egress = await this.api.setEgress(id, {
          internet: false,
          presets: this.opts.presets ?? DEFAULTS.presets,
          allow: this.opts.allow ?? [],
        })
      }
      if (pack) {
        await this.api.putFile(id, '/tmp/.opencode-kosa8-in.tgz', pack.tgz)
        const r = await this.api.exec(id, ['sh', '-c', `mkdir -p ${SANDBOX_ROOT} && tar -xzf /tmp/.opencode-kosa8-in.tgz -C ${SANDBOX_ROOT} && rm -f /tmp/.opencode-kosa8-in.tgz`], { timeoutS: 300 })
        if (r.exit !== 0) throw new Error(`unpacking the project in the sandbox failed: ${(r.stderr || r.stdout).slice(0, 500)}`)
      } else {
        await this.api.exec(id, ['mkdir', '-p', SANDBOX_ROOT], { timeoutS: 60 })
      }
      return { id, manifest: pack?.manifest ?? new Map(), egress, renewedAt: this.now(), files: files.length }
    } catch (e) {
      await this.api.delete(id).catch(() => {})
      throw e
    }
  }

  /** What differs between the sandbox's /workspace and what was last copied in or pulled. */
  async changes(sessionID: string, signal?: AbortSignal): Promise<{ box: Box; diff: Diff; sums: Manifest }> {
    const box = await this.get(sessionID)
    const r = await this.api.exec(
      box.id,
      ['sh', '-c', `cd ${SANDBOX_ROOT} && find . -type f ! -path './.git/*' ! -path '*/node_modules/*' -print0 | xargs -0 -r sha256sum`],
      { timeoutS: 300, signal },
    )
    if (r.exit !== 0) throw new Error(`listing the sandbox's files failed: ${(r.stderr || r.stdout).slice(0, 500)}`)
    const sums: Manifest = new Map()
    for (const [rel, h] of parseSums(r.stdout)) if (!excluded(rel, this.excludeRe) && !excluded(rel, PLATFORM_FILES)) sums.set(rel, h)
    const diff = diffManifests(box.manifest, sums)
    // New files the project's .gitignore ignores (build output, caches) stay in the sandbox.
    const ignored = gitIgnored(this.worktree, diff.added)
    if (ignored.size) diff.added = diff.added.filter((p) => !ignored.has(p))
    return { box, diff, sums }
  }

  /**
   * Copy files the sandbox added or changed back into the project. Files it
   * removed are listed, not deleted here.
   */
  async pull(sessionID: string, o: { only?: string[]; signal?: AbortSignal } = {}): Promise<{ written: string[]; removed: string[]; skipped: string[] }> {
    const { box, diff, sums } = await this.changes(sessionID, o.signal)
    let want = [...diff.added, ...diff.changed]
    if (o.only?.length) {
      const only = new Set(o.only.map((p) => p.replace(/^\.\//, '')))
      want = want.filter((p) => only.has(p))
    }
    const written: string[] = []
    const skipped: string[] = []
    for (const rel of want) {
      const data = await this.api.getFile(box.id, `${SANDBOX_ROOT}/${rel}`, o.signal)
      if (!data) {
        skipped.push(rel)
        continue
      }
      try {
        safeWrite(this.worktree, rel, data)
        box.manifest.set(rel, sums.get(rel)!)
        written.push(rel)
      } catch (e) {
        this.log('warn', String((e as Error).message))
        skipped.push(rel)
      }
    }
    return { written, removed: diff.removed, skipped }
  }

  /** Delete the session's sandbox. */
  async drop(sessionID: string): Promise<boolean> {
    const p = this.boxes.get(sessionID)
    if (!p) return false
    this.boxes.delete(sessionID)
    const box = await p.catch(() => null)
    if (!box) return false
    await this.api.delete(box.id)
    this.log('info', `deleted sandbox ${box.id}`)
    return true
  }

  async dropAll(): Promise<void> {
    await Promise.allSettled([...this.boxes.keys()].map((k) => this.drop(k)))
  }

  /** Run a shell command in the sandbox, from a folder under /workspace. */
  async sh(sessionID: string, command: string, o: { cwd?: string; timeoutS?: number; signal?: AbortSignal } = {}) {
    const box = await this.get(sessionID)
    const cwd = o.cwd || SANDBOX_ROOT
    // bash when the image has it, else sh; the command is passed as $0, never spliced into the script.
    const script = `cd ${shq(cwd)} || exit 1; if command -v bash >/dev/null 2>&1; then exec bash -c "$0"; else exec sh -c "$0"; fi`
    return this.api.exec(box.id, ['sh', '-c', script, command], { timeoutS: o.timeoutS, signal: o.signal })
  }
}

/** Which of these project-relative paths git ignores here (none outside a git repo). */
export function gitIgnored(root: string, rels: string[]): Set<string> {
  if (!rels.length) return new Set()
  const r = spawnSync('git', ['-C', root, 'check-ignore', '--no-index', '-z', '--stdin'], { input: rels.join('\0') + '\0', encoding: 'utf8' })
  if (r.status !== 0 && r.status !== 1) return new Set()
  return new Set((r.stdout || '').split('\0').filter(Boolean))
}
