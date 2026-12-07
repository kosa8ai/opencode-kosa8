/**
 * opencode-kosa8: run OpenCode's shell and file tools in a kosa8 Cloud sandbox.
 *
 * Each OpenCode session gets its own sandbox (an isolated Linux microVM),
 * created on the first tool call, with the project copied to /workspace and
 * outbound network limited to an allow-list. Changed files come back to the
 * project only through the kosa8_pull tool (or autoPull). The sandbox is
 * deleted when the session is deleted, when OpenCode shuts down, or after
 * idleTimeoutS without a tool call.
 *
 * Needs KOSA8_API_KEY in the environment. https://kosa8.com
 */
import type { Plugin } from '@opencode-ai/plugin'
import { Kosa8Api } from './api.ts'
import { SandboxManager, type Kosa8Options, type Log } from './manager.ts'
import { createTools } from './tools.ts'
import { SANDBOX_ROOT } from './sync.ts'

export type { Kosa8Options } from './manager.ts'

/** Built-in tools that would change local files behind the sandbox's back. */
const LOCAL_WRITERS = new Set(['apply_patch', 'patch', 'multiedit'])

export const Kosa8Plugin: Plugin = async (input, options) => {
  if (process.env.OPENCODE_KOSA8_DISABLE === '1') return {}
  const opts = { ...((options || {}) as Kosa8Options) }
  const apiKey = process.env.KOSA8_API_KEY || ''
  const client = input.client as any

  const log: Log = (level, message, extra) => {
    client?.app?.log?.({ body: { service: 'opencode-kosa8', level, message, extra } })?.catch?.(() => {})
  }

  if (!apiKey) {
    log('error', 'KOSA8_API_KEY is not set: opencode-kosa8 is off and tools run locally. Create a key at https://app.kosa8.com (Keys).')
    return {}
  }

  const api = new Kosa8Api({ apiKey, baseUrl: opts.baseUrl || process.env.KOSA8_API_URL })
  const parents = new Map<string, string>()
  const rootOf = async (id: string): Promise<string> => {
    let cur = id
    for (let i = 0; i < 8; i++) {
      let parent = parents.get(cur)
      if (parent === undefined) {
        try {
          const r = await client?.session?.get?.({ path: { id: cur } })
          parent = (r?.data?.parentID as string) || ''
        } catch {
          parent = ''
        }
        parents.set(cur, parent)
      }
      if (!parent) return cur
      cur = parent
    }
    return cur
  }

  const manager = new SandboxManager({ api, opts, worktree: input.worktree || input.directory, rootOf, log })
  log('info', 'opencode-kosa8 loaded: shell and file tools run in kosa8 Cloud sandboxes')

  return {
    tool: createTools(manager),

    'tool.execute.before': async (i) => {
      if (LOCAL_WRITERS.has(i.tool)) {
        throw new Error(`opencode-kosa8: ${i.tool} would change files on the user's machine, but this session works in a kosa8 sandbox. Use the edit or write tool (or bash) instead.`)
      }
    },

    'experimental.chat.system.transform': async (_i, output) => {
      output.system.push(
        [
          '## kosa8 sandbox',
          `Your bash, read, write, edit, glob, grep and list tools run in a kosa8 Cloud sandbox (an isolated Linux microVM), not on the user's machine.`,
          `The project was copied to ${SANDBOX_ROOT}; local project paths map there. Work in ${SANDBOX_ROOT}.`,
          'Outbound network may be limited to package registries and a few allowed hosts; if a download is refused, say which host and ask the user to allow it.',
          "Your changes stay in the sandbox until copied back: when the task is done, or the user asks, call kosa8_changes to show them and kosa8_pull to copy them into the user's project.",
        ].join('\n'),
      )
    },

    event: async ({ event }) => {
      const e = event as any
      if (e.type === 'session.deleted') {
        const id = e.properties?.info?.id
        if (id) await manager.drop(id).catch((err) => log('warn', `deleting the sandbox failed: ${err?.message || err}`))
      } else if (e.type === 'session.idle' && opts.autoPull) {
        const id = e.properties?.sessionID
        if (id && manager.has(id)) {
          const r = await manager.pull(id).catch((err) => (log('warn', `autoPull failed: ${err?.message || err}`), null))
          if (r?.written.length) log('info', `copied back ${r.written.length} file(s)`, { files: r.written })
        }
      }
    },

    dispose: async () => {
      await manager.dropAll()
    },
  }
}

/** OpenCode 1.x plugin module: { id, server }. Older OpenCode loads the named Kosa8Plugin export. */
export default { id: 'opencode-kosa8', server: Kosa8Plugin }
