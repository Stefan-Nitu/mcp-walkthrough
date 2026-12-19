import { createHash } from "node:crypto";
import { rmSync } from "node:fs";
import * as http from "node:http";
import * as net from "node:net";

const SOCKET_DIR = "/tmp";
const SOCKET_PREFIX = "walkthrough-bridge-";

function socketPathForDir(dir: string): string {
  const normalized = dir.replace(/\/+$/, "");
  const hash = createHash("sha256")
    .update(normalized)
    .digest("hex")
    .slice(0, 16);
  return `${SOCKET_DIR}/${SOCKET_PREFIX}${hash}.sock`;
}

export interface BridgeSockets {
  listenFor(folders: string[]): Promise<{ opened: string[]; errors: Error[] }>;
  close(): void;
}

// The MCP server looks for a socket named after a folder it was given, so the
// window needs one for each of its workspace folders.
export function createBridgeSockets(
  onRequest: http.RequestListener,
): BridgeSockets {
  const servers = new Map<string, http.Server>();

  async function listenFor(folders: string[]) {
    for (const [folder, server] of servers) {
      if (folders.includes(folder)) continue;
      server.close();
      servers.delete(folder);
    }

    const opened: string[] = [];
    const errors: Error[] = [];
    for (const folder of folders) {
      if (servers.has(folder)) continue;
      try {
        servers.set(folder, await openSocket(folder, onRequest));
        opened.push(socketPathForDir(folder));
      } catch (err) {
        errors.push(err as Error);
      }
    }
    return { opened, errors };
  }

  function close() {
    for (const server of servers.values()) server.close();
    servers.clear();
  }

  return { listenFor, close };
}

async function openSocket(
  folder: string,
  onRequest: http.RequestListener,
): Promise<http.Server> {
  const path = socketPathForDir(folder);
  if (await isAnswering(path)) {
    throw new Error(`another window is already listening for ${folder}`);
  }
  // A crashed window leaves its socket file behind, which blocks listening.
  rmSync(path, { force: true });

  return new Promise((resolve, reject) => {
    const server = http.createServer(onRequest);
    server.on("error", reject);
    server.listen(path, () => resolve(server));
  });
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
