[![NPM Version](https://img.shields.io/npm/v/mcp-walkthrough)](https://www.npmjs.com/package/mcp-walkthrough)
[![NPM Downloads](https://img.shields.io/npm/dm/mcp-walkthrough)](https://www.npmjs.com/package/mcp-walkthrough)
[![CI Status](https://github.com/Stefan-Nitu/mcp-walkthrough/actions/workflows/ci.yml/badge.svg)](https://github.com/Stefan-Nitu/mcp-walkthrough/actions/workflows/ci.yml)
[![MIT Licensed](https://img.shields.io/npm/l/mcp-walkthrough)](https://github.com/Stefan-Nitu/mcp-walkthrough/blob/main/LICENSE)

# MCP Walkthrough

An MCP server for interactive code walkthroughs with voice narration. Opens files, highlights code, shows inline explanations with a teleprompter-style bubble, and reads each step aloud using neural text-to-speech.

Works with **any MCP client**: Claude Code, Cursor, VS Code Copilot, Gemini CLI, Codex CLI, Windsurf.

## Install

### All clients at once

```bash
npx add-mcp mcp-walkthrough --name walkthrough
```

Auto-detects which AI coding tools you have and configures all of them.

### Manual (any client)

Add to your MCP config (`mcpServers` key):

```json
{
  "walkthrough": {
    "command": "npx",
    "args": ["-y", "mcp-walkthrough"]
  }
}
```

| Client | Config file |
|---|---|
| Claude Code | `.mcp.json` (project) or `~/.claude.json` (global) |
| Cursor | `.cursor/mcp.json` (project) or `~/.cursor/mcp.json` (global) |
| VS Code Copilot | `.vscode/mcp.json` |
| Windsurf | `~/.codeium/windsurf/mcp_config.json` |

### Skill

The server ships an [Agent Skill](https://agentskills.io), `explaining-code`, and serves it through MCP's [Skills extension](https://modelcontextprotocol.io/extensions/skills/overview). A client that supports the extension offers the skill once the server is connected; there is nothing else to install. With it, the agent shows code in your editor when you ask how something works, and writes steps that sound right when read aloud.

Claude Code 2.1.331 or later loads it when you ask for an explanation. To run it yourself, type `/walkthrough:explaining-code`, starting with the name you gave the server. Claude Code does not load skills from servers in `claude -p`, in the Agent SDK or from `claude_desktop_config.json`; its documentation lists [the supported setups](https://code.claude.com/docs/en/mcp#where-mcp-skills-are-supported).

If the skill is missing, start a new session first: the first start with `npx` includes the download, which can take longer than Claude Code waits. After an upgrade from 0.4.0 or earlier, it can stay missing for up to 7 days, because Claude Code remembers, for each project folder, that the old server didn't answer in time. To make it ask again, run this in that folder, then start a new session:

```bash
MCP_PROTOCOL_NEGOTIATION=auto claude mcp get walkthrough
```

For a client without the extension, install the skill from this repository:

```bash
npx skills add stefan-nitu/mcp-walkthrough
```

Where the server already provides the skill, a copy makes it appear twice. Remove one you installed earlier, when it was called `mcp-walkthrough`.

> **Note:** Requires Node.js 20 or later, and VS Code, VS Code Insiders, or Cursor. A companion VS Code extension is automatically installed on `npm install`.

## What It Does

Text in a terminal isn't enough when an AI explains a solution. MCP Walkthrough opens files in VS Code, highlights specific lines, shows rich markdown explanations, and narrates each step with a natural-sounding voice.

**Teleprompter pattern:** The explanation bubble builds up as the agent narrates — each highlight's text appends in bold, then unbolds when done. Selection moves through the code in sync with the voice.

## Tools

| Tool | Description |
|---|---|
| **walkthrough** | One tool for all code presentation — 1 step with `explanation` shows an inline bubble; 1 step without `explanation` highlights only; N steps start a narrated tour; `action: "clear"` clears bubbles; `action` in `next`/`prev`/`goto`/`stop`/`pause`/`resume` navigates; empty args returns status |
| **show_code** | Open a file and highlight specific lines — ergonomic shortcut for the no-commentary case |
| **settings** | Global config: voice, bubbles, autoplay, autoplayDelay |
| **walkthrough_voice_selection** | Change narrator voice, audition voices, list available |
| **get_selection** | Read the currently highlighted code in VS Code |

### walkthrough

The single entry point for code presentation — dispatches by arguments.

**Multi-step narrated tour** (N steps):

```json
{
  "steps": [
    {
      "file": "/absolute/path/to/file.ts",
      "line": 33,
      "endLine": 48,
      "title": "Text Preparation",
      "explanation": "Intro context — narrated first, shown in bubble.",
      "highlights": [
        { "line": 35, "endLine": 36, "narration": "First section explained." },
        { "line": 37, "endLine": 40, "narration": "Second section explained." }
      ]
    }
  ]
}
```

**With highlights (teleprompter):**
- Bubble shows `explanation` — TTS narrates it
- Each highlight appends `narration` in **bold** — selection moves to the highlight's lines
- After the last highlight, all text unbolds and navigation controls appear

**Without highlights:** Simple bubble + full narration of the explanation.

**Single-step explain** (1 step with `explanation`): same shape, one entry in `steps`. Renders one bubble, no tour state.

**Highlight only** (1 step without `explanation`): `{ "steps": [{ "file": "…", "line": 10, "endLine": 15 }] }`. Equivalent to `show_code`.

**Navigation:** `{ "action": "next" | "prev" | "goto" | "stop" | "pause" | "resume" }`. For `goto`, pass `step` (0-based index); it jumps to the start of that step. `pause` silences the tour where it is, and `resume` replays the current narration from its start. Next, previous and `goto` also resume a paused tour. On the first step, `prev` replays it. Explaining something during a tour pauses it, and the reply has `pausedTour: true`; `resume` goes on where it was. Each returns the tour's status, or `{ ok: false, error }` when no tour is running or the step is out of range.

**Clear bubbles:** `{ "action": "clear" }`.

**Status:** call with no arguments — returns `{ ok, active, paused, currentStep, totalSteps, highlight, title }`. `currentStep` is 0-based and `null` when no tour is running; `highlight` is `{ index, total }` (0-based) while a highlight is narrating, otherwise `null`; `title` is the step's title or `null`.

### show_code

Ergonomic single-shot highlight — same as a `walkthrough` with one step that has no `explanation`.

```json
{ "file": "/absolute/path/to/file.ts", "line": 10, "endLine": 15 }
```

### settings

View or update global config. Changes persist across sessions.

```json
{ "voice": true, "autoplay": false, "autoplayDelay": 2000 }
```

- **voice** — Toggle voice narration on/off
- **showBubbles** — Toggle explanation bubbles on/off. With them off, the code is still opened, highlighted and read out
- **autoplay** — Auto-advance to next step after narration finishes. With voice off, the tour waits for Next
- **autoplayDelay** — Extra wait in ms after a step has been read out, before autoplay moves on. Any control ends it early

### Keyboard Shortcuts

Shown at the bottom of every tour bubble. They work only while a tour is running, so outside a tour `Cmd+Shift+arrow` keeps its usual text-selection behavior. Use `Ctrl` instead of `Cmd` on Windows and Linux. The last step stays on screen after it has been read out, until you dismiss it.

| Shortcut | Action |
|---|---|
| `Cmd+Shift+→` | Next step |
| `Cmd+Shift+←` | Previous step |
| `Cmd+Shift+↑` | Pause / resume |
| `Cmd+Shift+↓` | Stop walkthrough, or dismiss it at the end |

## How It Works

```
AI Agent  →  MCP Server (stdio)  →  Unix socket  →  VS Code Extension  →  Editor API + TTS
```

1. Agent calls walkthrough tools via MCP
2. MCP server sends steps to VS Code extension via workspace-specific Unix socket
3. Extension shows bubbles, moves selection, narrates with TTS (Edge TTS + native fallback)
4. Each VS Code window gets its own socket — multiple windows work independently, and a multi-root window is found from any of its folders
5. The keyboard stays where you're typing, such as in the terminal — code appears in the editor beside it

TTS runs in the VS Code extension, not the MCP server. Keyboard shortcuts trigger the same narration path as MCP tool calls.

### Finding the editor window

Each window's extension listens on a socket of its own, and leaves a link to it for each of its workspace folders. The server finds windows through those links.

A request that shows files goes to the window open on one of their parent folders, the nearest one first. If several windows have that folder open, such as VS Code and Cursor on the same project, the one you used last comes first. A tour prefers a window that holds all of its steps, and its controls (`next`, `stop`, status and the rest) go to the window it started in. If the same session then explains something in another window, the tour is paused, so that they don't read over each other.

For a request without files, the server tries these in order, walking up from each folder:

- the window that showed something last
- `WALKTHROUGH_WORKSPACE`, if set
- the workspace roots the MCP client reports, if it supports roots
- the server's working directory

Reading the selection tries the window that showed something last at the end instead, since you usually select code in your own project's window.

A socket nothing listens on, such as one a crashed window left behind, is skipped. If none of these lead to your project, for example with a global config whose server starts in your home directory, set `WALKTHROUGH_WORKSPACE` to the folder open in the editor:

```json
{
  "walkthrough": {
    "command": "npx",
    "args": ["-y", "mcp-walkthrough"],
    "env": { "WALKTHROUGH_WORKSPACE": "/absolute/path/to/project" }
  }
}
```

## Troubleshooting

**"No walkthrough bridge socket found"** means no editor window is listening for any folder the server searched. The error lists them in `searched`.

- Check that the extension is installed: `cursor --list-extensions | grep walkthrough` (or `code --list-extensions`).
- Opening a window should show "Walkthrough bridge listening on …". If it doesn't, reload the window.
- `ls -l /tmp/walkthrough-bridge-*.sock` lists the sockets of open windows and the links that lead to them. A crashed window's files stay until the next window opens. The error's `otherSockets` counts the sockets, not the links.
- Pass absolute file paths inside a folder open in the editor. If a request without files fails, set `WALKTHROUGH_WORKSPACE` as shown above.

**"Could not reach VS Code"** means a socket exists but nothing answers on it, which is what a closed or crashed window leaves behind. The error lists those sockets in `unreachable`. Reload the editor window to restart the bridge.

**"Highlight … is outside step range …"** means a highlight in a tour starts before its step's `line` or ends after its `endLine`. Widen the step's range, or give the highlight its own step.

## Development

```bash
bun install
bun test              # Unit and protocol tests
bun run build         # Builds MCP server + VS Code extension
bun run test:fresh-install   # Packs, installs and runs the built server
bun run typecheck     # Type checking
bun run lint          # Biome linting
```

### Local Testing

**MCP server** (npm global):
```bash
npm run build && npm install -g .
```

**VS Code extension:**
```bash
cd vscode-extension && node esbuild.js
npx @vscode/vsce package --allow-missing-repository -o walkthrough-bridge.vsix
code --install-extension walkthrough-bridge.vsix --force
```
Then restart VS Code (not just reload — extension code is cached).

## License

MIT

## Related Projects

- [Model Context Protocol](https://modelcontextprotocol.io) — MCP specification
- [MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk) — SDK used by this server
- [add-mcp](https://github.com/neondatabase/add-mcp) — Install MCP servers across all clients
