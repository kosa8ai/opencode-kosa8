# opencode-kosa8

Run [OpenCode](https://opencode.ai)'s shell and file tools in an isolated [kosa8 Cloud](https://kosa8.com) sandbox instead of on your machine.

Each OpenCode session gets its own sandbox: a Linux microVM with its own kernel and disk. The plugin copies your project into it, limits its outbound network to an allow-list, and deletes it when the session ends. The model's `bash`, `read`, `write`, `edit`, `glob` and `grep` calls all run inside the sandbox. Your files change only when you copy results back with `kosa8_pull`, and OpenCode asks you first.

## Install

1. Create an API key at [app.kosa8.com](https://app.kosa8.com) (Keys) and export it in the shell you start OpenCode from:

   ```sh
   export KOSA8_API_KEY=...
   ```

   The key is read from the environment only. Never put it in `opencode.json`.

2. Add the plugin to `opencode.json`, in the project or in `~/.config/opencode/`:

   ```json
   {
     "$schema": "https://opencode.ai/config.json",
     "plugin": ["opencode-kosa8"]
   }
   ```

   To pass options:

   ```json
   {
     "plugin": [["opencode-kosa8", { "template": "node", "size": "4x8", "allow": ["api.example.com"] }]]
   }
   ```

OpenCode installs npm plugins itself at startup.

## What runs where

| | Where |
| --- | --- |
| The model and the OpenCode UI | Your machine and your model provider, as usual |
| `bash`, `read`, `write`, `edit`, `glob`, `grep`, `list` | The session's kosa8 sandbox, in `/workspace` |
| `kosa8_changes` | Lists files added, changed or removed in the sandbox. It changes nothing. |
| `kosa8_pull` | Copies added and changed files back into your project, after asking you |
| `webfetch`, `websearch`, `todowrite`, `task`, MCP tools, LSP | Your machine, as usual |
| `apply_patch` (and `patch`, `multiedit`) | Blocked: it would edit local files the sandbox doesn't see. The model uses `edit` or `write` instead. |

Paths from your project, like `/home/me/app/src/x.ts`, map to `/workspace/src/x.ts` in the sandbox. Subagent sessions share their parent session's sandbox.

## Lifecycle

- **Created** on the session's first tool call. Then the project is copied in.
  - In a git repo, the copy holds the files `git ls-files` lists: tracked files plus untracked ones that aren't ignored.
  - Elsewhere it holds every file except `node_modules` and `.git`.
- **Never copied, in either direction:**
  - `.env` and `.env.*`, `*.pem` and `*.key`
  - SSH keys (`id_rsa*`, `id_ed25519*`)
  - `.npmrc`, `.pypirc` and `.netrc`
  - `.git/`, `node_modules/`, `.opencode/`, `__pycache__/` and `*.pyc`
  - Add your own patterns with `exclude`.
- **Kept alive** while you work: each tool call pushes its timeout back.
- **Deleted when:**
  - the session is deleted;
  - OpenCode shuts down;
  - `idleTimeoutS` (default 30 minutes) passes with no tool call.

  It is created with `on_timeout: "delete"`, so a crashed OpenCode doesn't leave it running.

## Network

By default the sandbox can reach only the `npm`, `pypi` and `github` egress presets, plus any hosts you list in `allow`. Everything else is refused: the plugin sets this with `PUT /v1/sandboxes/{id}/egress` right after it creates the sandbox. To see the presets, run `curl -H "Authorization: Bearer $KOSA8_API_KEY" https://api.kosa8.com/v1/egress/presets`. Set `"egress": "open"` to allow the whole internet.

## Options

| Option | Default | |
| --- | --- | --- |
| `template` | `universal-2x4` | Any key from `GET /v1/templates`, for example `node`, `python` or `base` |
| `size` | the template's | vCPU x GiB, such as `4x8` |
| `idleTimeoutS` | `1800` | Seconds without a tool call before the sandbox is deleted |
| `egress` | `"locked"` | `"open"` allows the whole internet |
| `presets` | `["npm","pypi","github"]` | Egress presets kept open when locked |
| `allow` | `[]` | More hosts (`api.example.com`, `*.example.com`) kept open |
| `exclude` | `[]` | More glob patterns kept out of the sandbox |
| `maxSyncMB` | `200` | Largest project to copy in |
| `autoPull` | `false` | Copy changed files back each time a session goes idle, without asking |
| `env` | `{}` | Environment variables for every command. The model can read them. |

Set `OPENCODE_KOSA8_DISABLE=1` to turn the plugin off for one run. If `KOSA8_API_KEY` is missing, the plugin logs an error and turns itself off, and tools run locally as usual.

## Limitations

- **Ignored files:** new files that your `.gitignore` ignores (build output, caches) stay in the sandbox and aren't pulled.
- **Removed files:** `kosa8_pull` copies added and changed files only. Files removed in the sandbox are listed but stay on your machine.
- **Copy direction:** the project is copied in once, when the sandbox is created. Edits you make locally during the session don't reach the sandbox.
- **Local tools:** LSP diagnostics and OpenCode's own file watcher see your local files, not the sandbox's.
- **Commands:** they run without a TTY. The `timeout` cap is one hour, and the default is 2 minutes, as in OpenCode.
- **Large projects:** a project over `maxSyncMB` fails to start. Exclude build outputs or data.
- **Pricing:** usage is billed by kosa8 under your plan. See [kosa8.com/pricing](https://kosa8.com/pricing).

## Develop

```sh
npm install
npm test                                 # unit tests against a fake kosa8 API
KOSA8_API_KEY=... node scripts/live-smoke.ts   # creates one real sandbox and deletes it
npm run build
```

Tests need Node 22.18+ (TypeScript type stripping).

## License

MIT
