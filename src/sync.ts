/** Moving the project between this machine and the sandbox. */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'

export const SANDBOX_ROOT = '/workspace'

/** Never copied into the sandbox, and never written back from it. */
export const DEFAULT_EXCLUDE = [
  '.git/**',
  'node_modules/**',
  '.env',
  '.env.*',
  '**/.env',
  '**/.env.*',
  '*.pem',
  '**/*.pem',
  '*.key',
  '**/*.key',
  '**/id_rsa*',
  '**/id_ed25519*',
  '**/.npmrc',
  '**/.pypirc',
  '**/.netrc',
  '.opencode/**',
  '**/__pycache__/**',
  '**/*.pyc',
  '**/.DS_Store',
]

export type Manifest = Map<string, string>

/** A glob (`*`, `**`, `?`) as a RegExp over forward-slash relative paths. */
export function globToRegExp(glob: string): RegExp {
  let re = ''
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]
    if (c === '*') {
      if (glob[i + 1] === '*') {
        i++
        if (glob[i + 1] === '/') {
          i++
          re += '(?:.*/)?'
        } else re += '.*'
      } else re += '[^/]*'
    } else if (c === '?') re += '[^/]'
    else if (c === '{') {
      const end = glob.indexOf('}', i)
      if (end < 0) re += '\\{'
      else {
        re += '(?:' + glob.slice(i + 1, end).split(',').map(escapeRe).join('|') + ')'
        i = end
      }
    } else re += escapeRe(c)
  }
  return new RegExp('^' + re + '$')
}

function escapeRe(s: string): string {
  return s.replace(/[.+^$()|[\]\\{}]/g, '\\$&')
}

export function excluded(rel: string, patterns: RegExp[]): boolean {
  return patterns.some((p) => p.test(rel))
}

/**
 * The project's files, relative, forward slashes. In a git repository this is
 * `git ls-files` (tracked plus untracked, not ignored); elsewhere a walk that
 * skips node_modules and .git. Symlinks and the exclude list are left out.
 */
export function listProjectFiles(root: string, exclude: string[], max = 20000): string[] {
  const pats = exclude.map(globToRegExp)
  let rels: string[] | null = null
  const g = spawnSync('git', ['-C', root, 'ls-files', '-co', '--exclude-standard', '-z'], { encoding: 'buffer', maxBuffer: 256 * 1024 * 1024 })
  if (g.status === 0) rels = g.stdout.toString('utf8').split('\0').filter(Boolean)
  if (!rels) {
    rels = []
    const walk = (dir: string) => {
      for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
        if (rels!.length > max) return
        if (d.name === 'node_modules' || d.name === '.git') continue
        const abs = path.join(dir, d.name)
        if (d.isDirectory()) walk(abs)
        else if (d.isFile()) rels!.push(path.relative(root, abs).split(path.sep).join('/'))
      }
    }
    walk(root)
  }
  const out: string[] = []
  for (const rel of rels) {
    if (excluded(rel, pats) || rel.includes('\n')) continue
    const st = fs.lstatSync(path.join(root, rel), { throwIfNoEntry: false })
    if (!st || !st.isFile()) continue
    out.push(rel)
    if (out.length > max) throw new Error(`opencode-kosa8: more than ${max} files to sync; add patterns to "exclude"`)
  }
  return out.sort()
}

export function sha256(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex')
}

/** A gzipped tar of the files, built with the system tar, plus their hashes. */
export function packFiles(root: string, files: string[], maxBytes: number): { tgz: Uint8Array; manifest: Manifest } {
  const manifest: Manifest = new Map()
  let total = 0
  for (const rel of files) {
    const data = fs.readFileSync(path.join(root, rel))
    total += data.length
    if (total > maxBytes) throw new Error(`opencode-kosa8: the project is over ${Math.round(maxBytes / 1048576)} MiB to sync; raise "maxSyncMB" or add patterns to "exclude"`)
    manifest.set(rel, sha256(data))
  }
  const t = spawnSync('tar', ['-czf', '-', '-C', root, '-T', '-'], { input: files.join('\n') + '\n', maxBuffer: maxBytes * 2 + 1048576, env: { ...process.env, COPYFILE_DISABLE: '1' } })
  if (t.status !== 0) throw new Error(`opencode-kosa8: tar failed: ${t.stderr?.toString().slice(0, 500)}`)
  return { tgz: new Uint8Array(t.stdout), manifest }
}

/** Parse `sha256sum` output (`<hash>  ./rel`) into relative path → hash. */
export function parseSums(out: string): Manifest {
  const m: Manifest = new Map()
  for (const line of out.split('\n')) {
    const x = /^([0-9a-f]{64})\s+\*?(?:\.\/)?(.+)$/.exec(line)
    if (x) m.set(x[2], x[1])
  }
  return m
}

export type Diff = { changed: string[]; added: string[]; removed: string[] }

export function diffManifests(before: Manifest, after: Manifest): Diff {
  const d: Diff = { changed: [], added: [], removed: [] }
  for (const [rel, h] of after) {
    const b = before.get(rel)
    if (b === undefined) d.added.push(rel)
    else if (b !== h) d.changed.push(rel)
  }
  for (const rel of before.keys()) if (!after.has(rel)) d.removed.push(rel)
  d.changed.sort(), d.added.sort(), d.removed.sort()
  return d
}

/**
 * Write a file that came from the sandbox into the project, refusing any
 * path that leaves the project root, here or through a symlinked folder.
 */
export function safeWrite(root: string, rel: string, data: Uint8Array): void {
  if (rel.startsWith('/') || rel.split('/').some((p) => p === '..' || p === '')) throw new Error(`refusing unsafe path ${JSON.stringify(rel)}`)
  const realRoot = fs.realpathSync(root)
  const target = path.join(realRoot, ...rel.split('/'))
  let dir = path.dirname(target)
  fs.mkdirSync(dir, { recursive: true })
  dir = fs.realpathSync(dir)
  if (dir !== realRoot && !dir.startsWith(realRoot + path.sep)) throw new Error(`refusing ${rel}: it resolves outside the project`)
  const st = fs.lstatSync(target, { throwIfNoEntry: false })
  if (st?.isSymbolicLink()) throw new Error(`refusing ${rel}: it is a symlink here`)
  fs.writeFileSync(target, data)
}

/**
 * Map a path the model gave (absolute on this machine, relative, or already a
 * sandbox path) to its sandbox path.
 */
export function toSandboxPath(p: string | undefined, worktree: string): string {
  if (!p || p === '.') return SANDBOX_ROOT
  const wt = worktree.replace(/\/+$/, '')
  if (p === wt) return SANDBOX_ROOT
  if (wt && p.startsWith(wt + '/')) return path.posix.join(SANDBOX_ROOT, p.slice(wt.length + 1))
  if (p.startsWith('/')) return path.posix.normalize(p)
  return path.posix.join(SANDBOX_ROOT, p)
}

/** Single-quote a string for sh. */
export function shq(s: string): string {
  return "'" + s.replace(/'/g, `'\\''`) + "'"
}
