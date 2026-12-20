import { createHash } from "node:crypto";
import {
  type Dirent,
  existsSync,
  readdirSync,
  readlinkSync,
  statSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SOCKET_DIR = "/tmp";
const SOCKET_PREFIX = "walkthrough-bridge-";

export function socketPathForDir(dir: string): string {
  const normalized = dir.replace(/\/+$/, "");
  const hash = createHash("sha256")
    .update(normalized)
    .digest("hex")
    .slice(0, 16);
  return join(SOCKET_DIR, `${SOCKET_PREFIX}${hash}.sock`);
}

// Each start directory is walked up to the filesystem root, nearest folder
// first, because the folder open in the editor may be any ancestor of the file
// being shown.
export function socketCandidates(startDirs: string[]): string[] {
  const files = bridgeFiles();
  const found: string[] = [];
  for (const start of startDirs) {
    let dir = resolve(start);
    while (true) {
      const windows = windowsWith(dir, files).filter(
        (path) => !found.includes(path),
      );
      found.push(...windows.sort((a, b) => lastUsed(b) - lastUsed(a)));
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return found;
}

// For each of its folders, a window leaves a link to its socket that starts with
// the folder's plain name. Up to 0.4.0, the socket itself had the plain name of
// the window's first folder.
function windowsWith(dir: string, files: Dirent[]): string[] {
  const plainName = basename(socketPathForDir(dir));
  const linkStart = plainName.replace(".sock", "-in-");
  const paths = files
    .filter(({ name }) => name === plainName || name.startsWith(linkStart))
    .flatMap((file) => {
      const path = join(SOCKET_DIR, file.name);
      if (!file.isSymbolicLink()) return [path];
      try {
        return [readlinkSync(path)];
      } catch {
        return []; // the window closed meanwhile
      }
    });
  return [...new Set(paths)].filter((path) => existsSync(path));
}

// A window touches its socket when it gets the focus, so of the windows that
// have the same folder open, the one the user was in last can come first.
function lastUsed(socketPath: string): number {
  return statSync(socketPath, { throwIfNoEntry: false })?.mtimeMs ?? 0;
}

// The spec requires file:// URIs, but Cursor sends plain absolute paths.
// Roots that are not local folders, such as remote workspaces, can have no
// bridge socket on this machine, so they are dropped.
export function rootsToDirs(roots: { uri: string }[]): string[] {
  return roots.flatMap((root) => {
    if (isAbsolute(root.uri)) return [root.uri];
    try {
      return [fileURLToPath(root.uri)];
    } catch {
      return [];
    }
  });
}

export function allBridgeSockets(): string[] {
  return bridgeFiles()
    .filter((file) => !file.isSymbolicLink())
    .map((file) => join(SOCKET_DIR, file.name));
}

function bridgeFiles(): Dirent[] {
  try {
    return readdirSync(SOCKET_DIR, { withFileTypes: true }).filter(
      ({ name }) => name.startsWith(SOCKET_PREFIX) && name.endsWith(".sock"),
    );
  } catch {
    return [];
  }
}
