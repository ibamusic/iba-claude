# OpenCode

This folder makes the Claude Code plugin in this repository work in OpenCode too. It is an OpenCode plugin
(`index.ts`) that reads the plugin folders listed in `.claude-plugin/marketplace.json` every time it loads. Nothing is
copied: change the Claude plugin as usual and OpenCode reloads it. Claude Code never reads this folder.

Install it from the repository README's "Use in OpenCode" section.

## What maps

| Claude Code | OpenCode |
| --- | --- |
| `skills/<name>/SKILL.md` | Skill `<plugin>:<name>`, read from the same file, so files beside it still resolve. |
| `commands/<name>.md` | Command `/<name>`. `$ARGUMENTS` and the numbered arguments are filled in; `` !`cmd` `` lines run in the session's folder first, so typed text never reaches a shell. |
| `agents/<name>.md` | Subagent `<plugin>:<name>` with the body as its prompt. `tools` becomes an allow-list, `maxTurns` the step limit, and `model` uses the `models` option (unmapped aliases use the session's model). |
| `.mcp.json` or `mcpServers` | An MCP server of the same name: `http`/`sse` become remote servers (sign in from OpenCode when it asks), `stdio` a local one. A server you configured yourself under the same name wins. |
| `PreToolUse` hooks | Run before OpenCode's `shell`, `edit`, `write`, `patch`, `read`, `grep` and `glob` calls, which reach the hook as `Bash`, `Edit`, `Write`, `Read`, `Grep` and `Glob`. Exit code 2 or a `deny` decision refuses the call, with the hook's reason. |
| `SessionStart` hooks | What the hook prints is added to the new session's instructions. |
| `mcp__<server>__<tool>` in any text | Rewritten to OpenCode's name for the tool, `<server>_<tool>`. |

Not carried over: other hook events (`PostToolUse`, `UserPromptSubmit`, `Stop` and the rest; `node opencode/index.ts`
lists any the plugin has under `notBridged`), command frontmatter `allowed-tools`, `model` and `argument-hint`, and
`@file` references inside commands.

## Options

Set them on the plugin entry, for example `{ "hooks": false }`:

| Option | Default | Meaning |
| --- | --- | --- |
| `hooks` | `true` | `false` skips the plugin's hooks. |
| `mcp` | `true` | `false` leaves its MCP servers out. |
| `plugins` | every plugin in the marketplace | Names of the plugins to load. |
| `models` | `{}` | Claude model alias to `provider/model` for agents, such as `{ "sonnet": "anthropic/claude-sonnet-5-5" }`. |

## Check

`node opencode/index.ts` (or `bun opencode/index.ts`) prints every skill, command, agent, server and hook it loads.
