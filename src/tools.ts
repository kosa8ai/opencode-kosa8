/** The tools that replace OpenCode's own, run in the session's kosa8 sandbox. */
import { tool, type ToolContext } from '@opencode-ai/plugin'
import * as path from 'node:path'
import type { SandboxManager } from './manager.ts'
import { SANDBOX_ROOT, globToRegExp, shq, toSandboxPath } from './sync.ts'

const MAX_OUTPUT = 50_000
const z = tool.schema

export function clip(s: string, max = MAX_OUTPUT): string {
  if (s.length <= max) return s
  const half = Math.floor(max / 2)
  return `${s.slice(0, half)}\n\n… ${s.length - max} characters cut …\n\n${s.slice(-half)}`
}

function rel(p: string): string {
  return p.startsWith(SANDBOX_ROOT + '/') ? p.slice(SANDBOX_ROOT.length + 1) : p
}

async function ask(ctx: ToolContext, permission: string, patterns: string[], always: string[], metadata: Record<string, unknown> = {}) {
  if (typeof ctx.ask === 'function') await ctx.ask({ permission, patterns, always, metadata })
}

export function createTools(m: SandboxManager) {
  const wt = m.worktree

  const bash = tool({
    description: `Runs a shell command in this session's kosa8 Cloud sandbox (an isolated Linux microVM), not on the user's machine. The project is at ${SANDBOX_ROOT}; commands start there unless workdir says otherwise. Network is limited to the allowed hosts. Output is capped at ${MAX_OUTPUT} characters.`,
    args: {
      command: z.string().describe('Shell command to run'),
      workdir: z.string().optional().describe(`Working directory; defaults to ${SANDBOX_ROOT}`),
      timeout: z.number().optional().describe('Timeout in milliseconds. Default 120000, at most 3600000.'),
      description: z.string().optional().describe('What the command does, in 5-10 words'),
    },
    async execute(args, ctx) {
      await ask(ctx, 'bash', [args.command], [args.command.split(/\s+/)[0] + ' *'], { description: args.description })
      const timeoutS = Math.min(Math.max(Math.round((args.timeout ?? 120_000) / 1000), 1), 3600)
      const cwd = toSandboxPath(args.workdir, wt)
      ctx.metadata?.({ title: args.description || args.command.slice(0, 80) })
      const r = await m.sh(ctx.sessionID, args.command, { cwd, timeoutS, signal: ctx.abort })
      let out = r.stdout + (r.stderr ? (r.stdout && !r.stdout.endsWith('\n') ? '\n' : '') + r.stderr : '')
      if (r.timedOut) out += `\n(stopped: the command ran past ${timeoutS} s)`
      return {
        title: args.description || args.command.slice(0, 80),
        output: clip(out) + (r.exit !== 0 && !r.timedOut ? `\n(exit code ${r.exit})` : ''),
        metadata: { exit: r.exit, sandbox: true, cwd },
      }
    },
  })

  const read = tool({
    description: `Reads a file from this session's kosa8 sandbox (project at ${SANDBOX_ROOT}; paths in the local project map there). Lines come numbered.`,
    args: {
      filePath: z.string().describe('Path of the file'),
      offset: z.number().optional().describe('First line to read, from 1'),
      limit: z.number().optional().describe('Most lines to read; default 2000'),
    },
    async execute(args, ctx) {
      const p = toSandboxPath(args.filePath, wt)
      await ask(ctx, 'read', [rel(p)], ['*'])
      const box = await m.get(ctx.sessionID)
      const data = await m.api.getFile(box.id, p, ctx.abort)
      if (!data) throw new Error(`File not found in the sandbox: ${p}`)
      if (data.subarray(0, 8000).includes(0)) return `${p} is a binary file (${data.length} bytes)`
      const lines = new TextDecoder().decode(data).split('\n')
      const start = Math.max(1, Math.floor(args.offset ?? 1))
      const end = Math.min(lines.length, start - 1 + (args.limit ?? 2000))
      const body = lines
        .slice(start - 1, end)
        .map((l, i) => `${String(start + i).padStart(5, ' ')}\t${l.length > 2000 ? l.slice(0, 2000) + '…' : l}`)
        .join('\n')
      const more = end < lines.length ? `\n\n(${lines.length - end} more lines; read on with offset ${end + 1})` : ''
      return { title: rel(p), output: clip(body + more), metadata: { lines: lines.length } }
    },
  })

  const write = tool({
    description: `Writes a file in this session's kosa8 sandbox, replacing it if it exists (project at ${SANDBOX_ROOT}). The user's machine changes only when kosa8_pull copies files back.`,
    args: {
      filePath: z.string().describe('Path of the file'),
      content: z.string().describe('The whole new content'),
    },
    async execute(args, ctx) {
      const p = toSandboxPath(args.filePath, wt)
      await ask(ctx, 'edit', [rel(p)], ['*'], { filepath: p })
      const box = await m.get(ctx.sessionID)
      await m.api.exec(box.id, ['mkdir', '-p', path.posix.dirname(p)], { timeoutS: 30 })
      await m.api.putFile(box.id, p, args.content, ctx.abort)
      return { title: rel(p), output: `Wrote ${p} (${args.content.length} characters) in the sandbox.`, metadata: {} }
    },
  })

  const edit = tool({
    description: `Replaces exact text in a file in this session's kosa8 sandbox (project at ${SANDBOX_ROOT}). oldString must occur exactly once unless replaceAll is true.`,
    args: {
      filePath: z.string().describe('Path of the file'),
      oldString: z.string().describe('The exact text to replace'),
      newString: z.string().describe('The text to put in its place'),
      replaceAll: z.boolean().optional().describe('Replace every occurrence'),
    },
    async execute(args, ctx) {
      const p = toSandboxPath(args.filePath, wt)
      await ask(ctx, 'edit', [rel(p)], ['*'], { filepath: p })
      if (args.oldString === args.newString) throw new Error('oldString and newString are the same')
      const box = await m.get(ctx.sessionID)
      const data = await m.api.getFile(box.id, p, ctx.abort)
      if (!data) throw new Error(`File not found in the sandbox: ${p}`)
      const text = new TextDecoder().decode(data)
      let next: string
      if (args.oldString === '') throw new Error('oldString is empty; use write to create a file')
      const n = text.split(args.oldString).length - 1
      if (n === 0) throw new Error(`oldString not found in ${p}; nothing changed`)
      if (n > 1 && !args.replaceAll) throw new Error(`oldString occurs ${n} times in ${p}; give more context or set replaceAll`)
      next = args.replaceAll ? text.split(args.oldString).join(args.newString) : text.replace(args.oldString, () => args.newString)
      await m.api.putFile(box.id, p, next, ctx.abort)
      return { title: rel(p), output: `Edited ${p} (${args.replaceAll ? n : 1} replacement${n > 1 && args.replaceAll ? 's' : ''}) in the sandbox.`, metadata: {} }
    },
  })

  const glob = tool({
    description: `Finds files by glob pattern (e.g. **/*.ts) in this session's kosa8 sandbox. node_modules and .git are skipped.`,
    args: {
      pattern: z.string().describe('Glob pattern'),
      path: z.string().optional().describe(`Folder to search; default ${SANDBOX_ROOT}`),
    },
    async execute(args, ctx) {
      const dir = toSandboxPath(args.path, wt)
      await ask(ctx, 'glob', [args.pattern], ['*'])
      const r = await m.sh(ctx.sessionID, `find ${shq(dir)} -type f ! -path '*/.git/*' ! -path '*/node_modules/*' 2>/dev/null | head -n 20000`, { timeoutS: 120, signal: ctx.abort })
      const re = globToRegExp(args.pattern.replace(/^\.\//, ''))
      const hits = r.stdout
        .split('\n')
        .filter(Boolean)
        .filter((f) => re.test(path.posix.relative(dir, f)))
      const shown = hits.slice(0, 100)
      const out = shown.length ? shown.join('\n') + (hits.length > 100 ? `\n(${hits.length - 100} more; narrow the pattern)` : '') : 'No files found'
      return { title: args.pattern, output: out, metadata: { count: hits.length } }
    },
  })

  const grep = tool({
    description: `Searches file contents with a regular expression (grep -E) in this session's kosa8 sandbox. Shows file:line:text, at most 200 matches.`,
    args: {
      pattern: z.string().describe('Regular expression (extended)'),
      path: z.string().optional().describe(`Folder or file to search; default ${SANDBOX_ROOT}`),
      include: z.string().optional().describe('Only files matching this glob, e.g. *.ts'),
    },
    async execute(args, ctx) {
      const dir = toSandboxPath(args.path, wt)
      await ask(ctx, 'grep', [args.pattern], ['*'])
      const inc = args.include ? ` --include=${shq(args.include)}` : ''
      const r = await m.sh(ctx.sessionID, `grep -rnIE --exclude-dir=.git --exclude-dir=node_modules${inc} -e ${shq(args.pattern)} ${shq(dir)} 2>/dev/null | head -n 201`, { timeoutS: 120, signal: ctx.abort })
      const lines = r.stdout.split('\n').filter(Boolean)
      const out = lines.length ? lines.slice(0, 200).map((l) => (l.length > 500 ? l.slice(0, 500) + '…' : l)).join('\n') + (lines.length > 200 ? '\n(more matches; narrow the search)' : '') : 'No matches found'
      return { title: args.pattern, output: out, metadata: { count: Math.min(lines.length, 200) } }
    },
  })

  const list = tool({
    description: `Lists a folder in this session's kosa8 sandbox (default ${SANDBOX_ROOT}).`,
    args: { path: z.string().optional().describe('Folder to list') },
    async execute(args, ctx) {
      const dir = toSandboxPath(args.path, wt)
      await ask(ctx, 'list', [dir], ['*'])
      const r = await m.sh(ctx.sessionID, `ls -la ${shq(dir)}`, { timeoutS: 60, signal: ctx.abort })
      return { title: rel(dir), output: clip(r.stdout || r.stderr), metadata: {} }
    },
  })

  const kosa8_changes = tool({
    description: 'Lists the files the kosa8 sandbox added, changed or removed in the project since it was copied in (or last pulled). Changes nothing.',
    args: {},
    async execute(_args, ctx) {
      const { box, diff } = await m.changes(ctx.sessionID, ctx.abort)
      const parts = [
        `Sandbox ${box.id}`,
        diff.added.length ? `Added (${diff.added.length}):\n${diff.added.join('\n')}` : '',
        diff.changed.length ? `Changed (${diff.changed.length}):\n${diff.changed.join('\n')}` : '',
        diff.removed.length ? `Removed (${diff.removed.length}):\n${diff.removed.join('\n')}` : '',
      ].filter(Boolean)
      if (parts.length === 1) parts.push('No changes.')
      return { title: 'kosa8 changes', output: clip(parts.join('\n\n')), metadata: { ...diff } }
    },
  })

  const kosa8_pull = tool({
    description: "Copies files the kosa8 sandbox added or changed back into the user's local project (asks the user first, as an edit). Files removed in the sandbox are listed, not deleted locally. Use when the work is done or the user asks to sync.",
    args: {
      paths: z.array(z.string()).optional().describe('Only these project-relative paths; default all changed files'),
    },
    async execute(args, ctx) {
      const { diff } = await m.changes(ctx.sessionID, ctx.abort)
      let want = [...diff.added, ...diff.changed]
      if (args.paths?.length) want = want.filter((p) => args.paths!.includes(p))
      if (!want.length) return { title: 'kosa8 pull', output: 'Nothing to copy back.' + (diff.removed.length ? `\nRemoved in the sandbox (not deleted locally): ${diff.removed.join(', ')}` : ''), metadata: {} }
      await ask(ctx, 'edit', want, ['*'], { files: want })
      const r = await m.pull(ctx.sessionID, { only: want, signal: ctx.abort })
      const out = [
        `Copied ${r.written.length} file(s) into ${wt}:`,
        ...r.written,
        r.skipped.length ? `\nSkipped: ${r.skipped.join(', ')}` : '',
        r.removed.length ? `\nRemoved in the sandbox (not deleted locally): ${r.removed.join(', ')}` : '',
      ].filter(Boolean)
      return { title: 'kosa8 pull', output: clip(out.join('\n')), metadata: { written: r.written } }
    },
  })

  return { bash, read, write, edit, glob, grep, list, kosa8_changes, kosa8_pull }
}
