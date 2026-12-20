import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  readdirSync,
  readlinkSync,
  symlinkSync,
  unlinkSync,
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

function pathFor(id: string): string {
  return join(SOCKET_DIR, `${SOCKET_PREFIX}${id}.sock`);
}

export interface BridgeSocket {
  path: string;
  linkFolders(folders: string[]): void;
  markUsed(): void;
  close(): void;
}

// Every window listens on a socket of its own, so windows with the same folder
// don't compete for a name, and closing one never cuts off another. The MCP
// server finds it through links, one for each of the window's folders.
export async function openBridgeSocket(
  onRequest: http.RequestListener,
): Promise<BridgeSocket> {
  await removeLeftovers();
  const id = randomUUID();
  const path = pathFor(id);
  const server = await listen(path, onRequest);
  setLastUsed(0); // opening a window in the background isn't using it
  let links: string[] = [];

  function linkFolders(folders: string[]) {
    for (const link of links) removeOwn(link);
    links = folders.map((folder) => pathFor(`${folderId(folder)}-in-${id}`));
    for (const link of links) symlinkSync(path, link);
    if (folders[0]) linkForOldServers(folders[0]);
  }

  // Servers up to 0.4.0 only look for the plain name of a window's first folder.
  function linkForOldServers(folder: string) {
    const link = pathFor(folderId(folder));
    if (existsSync(link)) return; // it leads to another window
    attempt(() => {
      readlinkSync(link); // only a link can be there and lead nowhere
      unlinkSync(link);
    });
    attempt(() => symlinkSync(path, link));
    links.push(link);
  }

  // Another window can have taken over the plain name in the meantime.
  function removeOwn(link: string) {
    attempt(() => {
      if (readlinkSync(link) === path) unlinkSync(link);
    });
  }

  // The MCP server first tries the window whose socket was modified last.
  function setLastUsed(time: Date | number) {
    attempt(() => utimesSync(path, time, time));
  }

  function markUsed() {
    setLastUsed(new Date());
    // Some systems clean /tmp, and links go even while the socket is in use.
    for (const link of links) attempt(() => symlinkSync(path, link));
  }

  return {
    path,
    linkFolders,
    markUsed,
    close() {
      linkFolders([]);
      server.close();
    },
  };
}

// For files in /tmp, which others can change or remove at any time.
function attempt(change: () => void): void {
  try {
    change();
  } catch {}
}

// Crashed windows leave their socket and links behind. A socket that is still
// being opened looks the same, so new files are left alone.
async function removeLeftovers(): Promise<void> {
  const files = readdirSync(SOCKET_DIR).filter(
    (name) => name.startsWith(SOCKET_PREFIX) && name.endsWith(".sock"),
  );
  await Promise.all(
    files.map(async (name) => {
      const path = join(SOCKET_DIR, name);
      if (!(await isAbandoned(path))) return;
      attempt(() => {
        const age = Date.now() - lstatSync(path).ctimeMs;
        if (age > 10_000) unlinkSync(path);
      });
    }),
  );
}

function listen(
  path: string,
  onRequest: http.RequestListener,
): Promise<http.Server> {
  return new Promise((resolve, reject) => {
    const server = http.createServer(onRequest);
    server.on("error", reject);
    server.listen(path, () => resolve(server));
  });
}

// Any other failure to connect, such as a lack of permission, says nothing about
// the window.
function isAbandoned(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const client = net.createConnection({ path }, () => {
      client.destroy();
      resolve(false);
    });
    client.on("error", ({ code }: NodeJS.ErrnoException) =>
      resolve(["ECONNREFUSED", "ENOENT", "ENOTSOCK"].includes(code ?? "")),
    );
  });
}
