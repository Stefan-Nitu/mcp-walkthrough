import { createHash } from "node:crypto";
import {
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
} from "node:fs";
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
  markUsed(): void;
  close(): void;
}

// A window listens on one socket, named after its first folder, with a number
// added if other windows already have that name. Its other folders get links to
// the socket, named after both, so the MCP server finds the window from any of
// them and windows that share a folder don't compete for its name.
export async function openBridgeSocket(
  firstFolder: string,
  onRequest: http.RequestListener,
): Promise<BridgeSocket> {
  let id = folderId(firstFolder);
  let server = await listen(socketPath(id), onRequest);
  for (let number = 2; !server; number++) {
    id = `${folderId(firstFolder)}-${number}`;
    server = await listen(socketPath(id), onRequest);
  }
  const path = socketPath(id);
  const listening = server;
  setLastUsed(0); // opening a window in the background isn't using it

  function linkFolders(folders: string[]) {
    const suffix = `-in-${id}.sock`;
    // Going by name also removes links that a crash left behind.
    for (const name of readdirSync(SOCKET_DIR)) {
      if (name.startsWith(SOCKET_PREFIX) && name.endsWith(suffix)) {
        rmSync(join(SOCKET_DIR, name), { force: true });
      }
    }
    for (const folder of folders.map(folderId)) {
      if (folder === id) continue; // the socket itself has this name
      symlinkSync(path, join(SOCKET_DIR, `${SOCKET_PREFIX}${folder}${suffix}`));
    }
  }

  // The MCP server first tries the window whose socket was modified last.
  function setLastUsed(time: Date | number) {
    try {
      utimesSync(path, time, time);
    } catch {} // removed from /tmp while the window was open
  }

  function markUsed() {
    setLastUsed(new Date());
  }

  function close() {
    linkFolders([]);
    listening.close();
  }

  return { path, linkFolders, markUsed, close };
}

function socketPath(id: string): string {
  return join(SOCKET_DIR, `${SOCKET_PREFIX}${id}.sock`);
}

// Resolves null when another window is listening there.
async function listen(
  path: string,
  onRequest: http.RequestListener,
): Promise<http.Server | null> {
  while (true) {
    try {
      return await tryListen(path, onRequest);
    } catch (err) {
      // Two windows binding at the same moment can also get EEXIST.
      const { code } = err as NodeJS.ErrnoException;
      if (code !== "EADDRINUSE" && code !== "EEXIST") throw err;
    }
    const checked = createdAt(path);
    if (await isAnswering(path)) return null;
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
