import { createHash } from "node:crypto";
import { readdirSync, rmSync, statSync, symlinkSync } from "node:fs";
import * as http from "node:http";
import * as net from "node:net";
import { join } from "node:path";

const SOCKET_DIR = "/tmp";
const SOCKET_PREFIX = "walkthrough-bridge-";

function folderId(folder: string): string {
  const normalized = folder.replace(/\/+$/, "");
  return createHash("sha256").update(normalized).digest("hex").slice(0, 16);
}

export interface BridgeSocket {
  path: string;
  linkFolders(folders: string[]): void;
  close(): void;
}

// A window listens on one socket, named after its first folder. Its other
// folders get links to it, named after both, so the MCP server finds the window
// from any of them and windows that share a folder don't compete for its name.
export async function openBridgeSocket(
  firstFolder: string,
  onRequest: http.RequestListener,
): Promise<BridgeSocket> {
  const id = folderId(firstFolder);
  const path = join(SOCKET_DIR, `${SOCKET_PREFIX}${id}.sock`);
  const server = await listen(path, firstFolder, onRequest);

  function linkFolders(folders: string[]) {
    const suffix = `-in-${id}.sock`;
    // Going by name also removes links that a crash left behind.
    for (const name of readdirSync(SOCKET_DIR)) {
      if (name.startsWith(SOCKET_PREFIX) && name.endsWith(suffix)) {
        rmSync(join(SOCKET_DIR, name), { force: true });
      }
    }
    for (const folder of folders) {
      const link = `${SOCKET_PREFIX}${folderId(folder)}${suffix}`;
      symlinkSync(path, join(SOCKET_DIR, link));
    }
  }

  function close() {
    linkFolders([]);
    server.close();
  }

  return { path, linkFolders, close };
}

async function listen(
  path: string,
  folder: string,
  onRequest: http.RequestListener,
): Promise<http.Server> {
  while (true) {
    try {
      return await tryListen(path, onRequest);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EADDRINUSE") throw err;
    }
    const checked = createdAt(path);
    if (await isAnswering(path)) {
      throw new Error(`another window is already listening for ${folder}`);
    }
    // A crashed window leaves its socket file behind, which blocks listening.
    // If the file changed since the check, another window has just replaced it.
    if (createdAt(path) === checked) rmSync(path, { force: true });
  }
}

function tryListen(
  path: string,
  onRequest: http.RequestListener,
): Promise<http.Server> {
  return new Promise((resolve, reject) => {
    const server = http.createServer(onRequest);
    server.on("error", reject);
    server.listen(path, () => resolve(server));
  });
}

function createdAt(path: string): number | undefined {
  return statSync(path, { throwIfNoEntry: false })?.ctimeMs;
}

function isAnswering(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const client = net.createConnection({ path }, () => {
      client.destroy();
      resolve(true);
    });
    client.on("error", () => resolve(false));
  });
}
