import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { SkillsClient } from "@modelcontextprotocol/client/ext/skills";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { loadSkills } from "@modelcontextprotocol/server/ext/skills/node";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { resetBridgeState } from "../src/bridge";
import { createServer } from "../src/server";
import { openBridgeSocket } from "../vscode-extension/src/bridge-sockets";

const REPO = join(import.meta.dir, "..");
const TOOLS = [
  "show_code",
  "walkthrough",
  "settings",
  "walkthrough_voice_selection",
  "get_selection",
];

type Mode = "auto" | "legacy";

const closers: (() => unknown)[] = [];
const originalCwd = process.cwd();
const originalWorkspace = process.env.WALKTHROUGH_WORKSPACE;
let scratchDir: string;

// Calls that name no file also search the working directory, so each test runs
// from an empty one, where no real editor window can answer.
beforeEach(() => {
  scratchDir = mkdtempSync(join(tmpdir(), "walkthrough-server-"));
  process.chdir(scratchDir);
  delete process.env.WALKTHROUGH_WORKSPACE;
  resetBridgeState();
});

afterEach(async () => {
  for (const close of closers.splice(0)) await close();
  process.chdir(originalCwd);
  rmSync(scratchDir, { recursive: true, force: true });
  if (originalWorkspace !== undefined) {
    process.env.WALKTHROUGH_WORKSPACE = originalWorkspace;
  }
});

async function until(condition: () => boolean): Promise<void> {
  while (!condition()) await Bun.sleep(5);
}

// The server end of a connection, served the way src/index.ts serves stdio.
async function serve(): Promise<InMemoryTransport> {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const skills = await loadSkills(join(REPO, "skills"));
  const handle = serveStdio(() => createServer(skills), {
    transport: serverSide,
  });
  closers.push(() => handle.close());
  return clientSide;
}

// Without `roots`, the client doesn't offer any.
async function connect(mode: Mode, roots?: unknown[]) {
  let offered = roots;
  let timesAsked = 0;
  const client = new Client(
    { name: "test-client", version: "1.0.0" },
    {
      capabilities: roots ? { roots: { listChanged: true } } : {},
      versionNegotiation: { mode },
    },
  );
  if (roots) {
    client.setRequestHandler("roots/list", () => {
      timesAsked++;
      return { roots: offered?.map((uri) => ({ uri: uri as string })) ?? [] };
    });
  }
  // Up to 2025-11-25 the server asks on its own, in the background.
  const askedAgain = async (before: number) => {
    if (mode !== "legacy" || !roots) return;
    await until(() => timesAsked > before);
    await Bun.sleep(1);
  };

  await client.connect(await serve());
  await askedAgain(0);

  return {
    client,
    timesAsked: () => timesAsked,
    changeRoots: async (next: unknown[]) => {
      offered = next;
      const before = timesAsked;
      if (mode === "legacy") await client.sendRootsListChanged();
      await askedAgain(before);
    },
    call: async (name: string, args: Record<string, unknown> = {}) => {
      const result = await client.callTool({ name, arguments: args });
      const [content] = result.content as { text: string }[];
      return JSON.parse(content?.text ?? "null");
    },
  };
}

// Stands in for an editor window with the folder open. Every reply says which
// window it came from.
async function openWindow(folder: string): Promise<{ requests: string[] }> {
  const requests: string[] = [];
  const socket = await openBridgeSocket(async (req, res) => {
    for await (const _ of req);
    requests.push(req.url ?? "");
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, window: folder }));
  });
  socket.linkFolders([folder]);
  closers.push(() => socket.close());
  return { requests };
}

const folderNamed = (name: string) => `${scratchDir}-${name}`;
const uriOf = (folder: string) => pathToFileURL(folder).href;

for (const [version, mode] of [
  ["2026-07-28", "auto"],
  ["2025-11-25", "legacy"],
] as const) {
  describe(`a client on MCP ${version}`, () => {
    test("gets every tool", async () => {
      // Arrange
      const { client } = await connect(mode);

      // Act
      const { tools } = await client.listTools();

      // Assert
      expect(client.getNegotiatedProtocolVersion()).toBe(version);
      expect(tools.map((tool) => tool.name)).toEqual(TOOLS);
    });

    test("is asked for its roots to find the window of a call that names no file", async () => {
      // Arrange
      const project = folderNamed("project");
      await openWindow(project);
      const { call } = await connect(mode, [uriOf(project)]);

      // Act
      const selection = await call("get_selection");
      const status = await call("walkthrough");

      // Assert
      expect(selection.window).toBe(project);
      expect(status.window).toBe(project);
    });

    test("is followed when its roots change", async () => {
      // Arrange
      const [before, after] = [folderNamed("before"), folderNamed("after")];
      await openWindow(before);
      await openWindow(after);
      const { call, changeRoots } = await connect(mode, [uriOf(before)]);
      await call("get_selection");

      // Act
      await changeRoots([uriOf(after)]);
      const selection = await call("get_selection");

      // Assert
      expect(selection.window).toBe(after);
    });

    test("can send its roots as plain paths, as Cursor does", async () => {
      // Arrange
      const project = folderNamed("project");
      await openWindow(project);
      const { call } = await connect(mode, [project]);

      // Act
      const selection = await call("get_selection");

      // Assert
      expect(selection.window).toBe(project);
    });

    test("moves a running tour once per call", async () => {
      // Arrange
      const project = folderNamed("project");
      const { requests } = await openWindow(project);
      const { call } = await connect(mode, [uriOf(project)]);
      const step = { file: `${project}/a.ts`, line: 1, explanation: "x" };
      await call("walkthrough", { steps: [step, step] });

      // Act
      await call("walkthrough", { action: "next" });

      // Assert
      const moves = requests.filter((url) => url === "/walkthrough/navigate");
      expect(moves).toHaveLength(1);
    });

    test("is served from the working directory when it has no roots", async () => {
      // Arrange
      await openWindow(process.cwd());
      const { call } = await connect(mode);

      // Act
      const selection = await call("get_selection");

      // Assert
      expect(selection.window).toBe(process.cwd());
    });

    test("is asked once, even when its roots can't be read", async () => {
      // Arrange
      await openWindow(process.cwd());
      const { call, timesAsked } = await connect(mode, [42]);

      // Act
      const selection = await call("get_selection");

      // Assert
      expect(selection.window).toBe(process.cwd());
      expect(timesAsked()).toBe(1);
    });
  });
}

test("serves a client that probes for MCP 2026-07-28, then falls back to initialize", async () => {
  // Arrange
  const clientSide = await serve();
  const replies: { id?: unknown; result?: { tools?: unknown[] } }[] = [];
  clientSide.onmessage = (message) => replies.push(message as object);
  await clientSide.start();
  const clientInfo = { name: "test-client", version: "1.0.0" };

  // Act
  for (const message of [
    {
      id: 1,
      method: "server/discover",
      params: {
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientInfo": clientInfo,
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    },
    {
      id: 2,
      method: "initialize",
      params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo },
    },
    { method: "notifications/initialized" },
    { id: 3, method: "tools/list" },
  ]) {
    await clientSide.send({ jsonrpc: "2.0", ...message });
  }
  await until(() => replies.some(({ id }) => id === 3));

  // Assert
  const tools = replies.find(({ id }) => id === 3)?.result?.tools;
  expect(tools).toHaveLength(TOOLS.length);
});

describe("the skill", () => {
  test("is served with every file intact", async () => {
    // Arrange
    const { client } = await connect("auto");
    const skills = new SkillsClient(client);

    // Act
    const { skills: served } = await skills.list();

    // Assert
    expect(served.map(({ frontmatter }) => frontmatter.name)).toEqual([
      "explaining-code",
    ]);
    for (const skill of served) {
      for (const file of skill.resources as { uri: string }[]) {
        expect((await skills.read(skill, file.uri)).verified).toBe(true);
      }
    }
  });

  test("names only tools and actions that exist", async () => {
    // Arrange
    const { client } = await connect("auto");
    const skills = new SkillsClient(client);
    const { skills: served } = await skills.list();
    const { tools } = await client.listTools();
    const walkthrough = tools.find(({ name }) => name === "walkthrough");
    const { action } = walkthrough?.inputSchema.properties as Record<
      string,
      { enum: string[] }
    >;

    // Act
    const { body = "" } = await skills.read(served[0] as (typeof served)[0]);
    const called = [...body.matchAll(/`(\w+)\(/g)].map(([, name]) => name);
    const actions = [...body.matchAll(/action: "(\w+)"/g)].map(([, a]) => a);

    // Assert
    expect(new Set(called)).toEqual(
      new Set(["show_code", "walkthrough", "get_selection"]),
    );
    expect(TOOLS).toEqual(expect.arrayContaining(called));
    expect(actions.length).toBeGreaterThan(0);
    expect(action?.enum).toEqual(expect.arrayContaining(actions));
  });
});

// Claude Code waits about 3 seconds for the first reply, then falls back to a
// protocol without skills, and asking every editor can take longer than that.
// Without a built extension there is nothing to install, so no editor is asked.
const VSIX = join(REPO, "vscode-extension/walkthrough-bridge.vsix");
test.skipIf(!existsSync(VSIX))(
  "answers while it is still checking the editors for the extension",
  async () => {
    // Arrange
    const log = join(scratchDir, "editor.log");
    const editorLog = () => (existsSync(log) ? readFileSync(log, "utf-8") : "");
    const cli = join(scratchDir, "code");
    writeFileSync(
      cli,
      `#!/bin/sh
echo started >> "${log}"
sleep 2
echo finished >> "${log}"
echo stefan-nitu.walkthrough-bridge
`,
    );
    chmodSync(cli, 0o755);
    const server = spawn(process.execPath, [join(REPO, "src/index.ts")], {
      cwd: scratchDir,
      env: { ...process.env, PATH: `${scratchDir}:/usr/bin:/bin` },
      stdio: ["pipe", "pipe", "ignore"],
    });
    closers.push(() => server.kill());

    // Act
    server.stdin.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "test-client", version: "1.0.0" },
        },
      })}\n`,
    );
    await once(server.stdout, "data");
    const logAtReply = editorLog();

    // Assert
    expect(logAtReply).not.toContain("finished");
    await until(() => editorLog().includes("started"));
  },
);
