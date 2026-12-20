import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

describe("settings", () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "walkthrough-home-"));
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  // Runs in another process with its own home folder, to stay away from the
  // developer's settings. `server` and `editor` are the MCP server's and the
  // extension's copies, which in real use also run in separate processes.
  function run(script: string): unknown {
    const { stdout } = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        `const server = await import("./src/config.ts");
         const editor = await import("./vscode-extension/src/config.ts");
         ${script}`,
      ],
      {
        cwd: join(import.meta.dir, ".."),
        env: { ...process.env, HOME: home, USERPROFILE: home },
      },
    );
    return JSON.parse(stdout.toString());
  }

  test("a change made by the server applies in a window that is already open", () => {
    // Act
    const voiceEnabled = run(`
      server.updateConfig({ voiceEnabled: false });
      console.log(editor.getConfig().voiceEnabled);
    `);

    // Assert
    expect(voiceEnabled).toBe(false);
  });

  test("a change keeps what another process changed before it", () => {
    // Act
    const settings = run(`
      editor.updateConfig({ autoplay: false });
      server.updateConfig({ voiceEnabled: false });
      console.log(JSON.stringify(server.getConfig()));
    `);

    // Assert
    expect(settings).toMatchObject({ autoplay: false, voiceEnabled: false });
  });
});
