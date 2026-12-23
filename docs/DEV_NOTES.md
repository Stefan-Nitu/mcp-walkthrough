# Walkthrough — Dev Notes

## Local Dev Setup

### MCP server (npm global)

Powers the `mcp-walkthrough` MCP tools in Claude Code.

```bash
npm run build && npm install -g .
```

Then restart MCP server via `/mcp` → reconnect mcp-walkthrough.

### VS Code extension (walkthrough-bridge)

Creates the `walkthrough-bridge-<hash>.sock` that the MCP server connects to.

```bash
cd vscode-extension
npx tsc -p ./ && npx @vscode/vsce package --allow-missing-repository -o walkthrough-bridge.vsix
code --install-extension walkthrough-bridge.vsix --force
```

Then **restart VS Code** (not just reload — extension code is cached until full restart).

### Cockpit integration

When used inside the cockpit monorepo, cockpit imports walkthrough's VS Code modules via adapter. Cockpit's extension owns the socket (`cockpit-bridge-<hash>.sock`). The standalone walkthrough-bridge extension is not needed in that mode.

Both extensions register `walkthrough.next/prev/stop` commands — they conflict if both are active. Disable one to test the other.

## Two MCP Protocols

Claude Code lists a server's skills only over MCP 2026-07-28. Version 2 of the SDK serves that revision and the ones before it, and three things follow:

- **`createServer()` returns a new server on every call.** `serveStdio` builds one to answer a client's `server/discover` probe, and another if that client falls back to `initialize`.
- **The client's roots arrive in two ways.** Up to 2025-11-25, the server asks for them once the client is ready, and again when they change. From 2026-07-28 on, a server can't send requests, so it answers a call that names no file by asking for the roots, and the client sends the call again with them. A handler must not do anything before that, or it does it twice.
- **The first reply has to come within about 3 seconds.** After that, Claude Code falls back to an older revision, and the session has no skill. So `src/index.ts` starts serving before it checks the editors for the extension, which takes seconds and must not block.

`package.json` holds the SDK to patch releases (`~`), because it says the `extensions` option, which serves the skill, may change in a minor one.

## Skill

The server serves every skill in `skills/` and doesn't start without that folder, so it has to stay in the package's `files`. `bun run test:fresh-install` checks a packed install.

A skill describes how the tools behave, so it goes stale when they change. `tests/server.test.ts` fails when it names a tool or an action that doesn't exist; check the rest by hand. Leave out anything that only one client understands, such as `mcp__walkthrough__` prefixes: the user picks the server's name.

## msedge-tts pnpm Enforcement

`msedge-tts` has `"preinstall": "npx only-allow pnpm"`. Bun doesn't run install scripts of untrusted dependencies, so `bun install` only reports it as blocked. Don't add it to `trustedDependencies`.

## Edge TTS Initialization

Edge TTS connects to Microsoft's servers on first use. The `getEdgeTts()` function lazily initializes the client. If the network is down, TTS falls back to native platform speech (`speakNative`).
