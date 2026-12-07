# Listing drafts (not part of the package)

## anomalyco/opencode: Ecosystem > Plugins row

Insert the row into the Plugins table in `services/site/src/docs/v1/content/ecosystem.mdx`, after `opencode-daytona`. Pad the cells to the table's column widths.

```md
| [opencode-kosa8](https://github.com/kosa8ai/opencode-kosa8)                                        | Run bash and file tools in an isolated kosa8 microVM sandbox with an egress allow-list; copy changes back on request              |
```

PR title: `docs: add opencode-kosa8 to the ecosystem plugins list`

PR body:

> Adds [opencode-kosa8](https://github.com/kosa8ai/opencode-kosa8) to the Plugins table on the Ecosystem page.
>
> The plugin runs the `bash`, `read`, `write`, `edit`, `glob` and `grep` tools in a per-session kosa8 Cloud sandbox (a Linux microVM).
> - The project is copied in, without `.env` files, keys or `.git`.
> - Outbound network is limited to package registries plus hosts you allow.
> - Changed files come back only through a `kosa8_pull` tool, which goes through OpenCode's `edit` permission.
> - The sandbox is deleted on `session.deleted`, on `dispose`, or after an idle timeout.
>
> It is tested against OpenCode 1.19.6 and the npm package is MIT licensed. This change is one table row in the English page only.

## awesome-opencode/awesome-opencode

Check that repo's CONTRIBUTING before opening anything. The entry text:

`opencode-kosa8`: run OpenCode's shell and file tools in an isolated kosa8 Cloud microVM with locked-down egress.
