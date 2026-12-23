#!/usr/bin/env node

// Packs the server, installs the tarball in an empty folder, and reads the tools
// and the skill from it. The skill is outside dist/, and the server doesn't start
// without it, so only a packed install shows that it ships. Build first.

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { SkillsClient } from "@modelcontextprotocol/client/ext/skills";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const repo = fileURLToPath(new URL("..", import.meta.url));
const workDir = mkdtempSync(join(tmpdir(), "walkthrough-fresh-install-"));

// The postinstall script would put the extension into this machine's editors.
function npm(...args) {
  return execFileSync("npm", [...args, "--ignore-scripts"], {
    cwd: workDir,
    encoding: "utf-8",
  });
}

try {
  const [{ filename }] = JSON.parse(npm("pack", repo, "--json"));
  writeFileSync(join(workDir, "package.json"), "{}");
  npm("install", `./${filename}`, "--no-audit", "--no-fund");

  const client = new Client(
    { name: "smoke-test", version: "1.0.0" },
    { versionNegotiation: { mode: "auto" } },
  );
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [join(workDir, "node_modules/mcp-walkthrough/dist/index.js")],
      cwd: workDir,
    }),
  );
  const { tools } = await client.listTools();
  const skills = new SkillsClient(client);
  const { skills: served } = await skills.list();
  if (served.length === 0) throw new Error("The server serves no skills");
  for (const skill of served) await skills.read(skill);
  await client.close();

  const toolNames = tools.map(({ name }) => name).join(", ");
  const skillNames = served.map(({ frontmatter }) => frontmatter.name);
  console.log(`PASS on Node.js ${process.version}`);
  console.log(`Tools: ${toolNames}. Skills: ${skillNames.join(", ")}`);
} finally {
  rmSync(workDir, { recursive: true, force: true });
}
