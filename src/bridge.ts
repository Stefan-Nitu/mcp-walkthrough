import { exec } from "node:child_process";
import { existsSync } from "node:fs";
import * as http from "node:http";
import { dirname, join } from "node:path";
import { json } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { resolveAllCodeClis } from "./code-cli.js";
import { allBridgeSockets, socketCandidates } from "./socket.js";
import { logger } from "./utils/logger.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const run = promisify(exec);

const EXTENSION_ID = "stefan-nitu.walkthrough-bridge";
// The ID editors gave the extension before it had a publisher. Both copies
// register the same commands, so whichever starts second fails.
const OLD_EXTENSION_ID = "undefined_publisher.walkthrough-bridge";
const VSIX_PATH = join(
  __dirname,
  "../vscode-extension/walkthrough-bridge.vsix",
);

export async function ensureExtensionInstalled(): Promise<void> {
  const clis = resolveAllCodeClis();
  if (clis.length === 0) {
    logger.warn(
      "Could not find VS Code CLI (code, code-insiders, or cursor). Install one or add it to PATH.",
    );
    return;
  }

  if (!existsSync(VSIX_PATH)) {
    logger.error({ path: VSIX_PATH }, "Extension .vsix not found");
    return;
  }

  // One at a time, because the same editor can be listed under several paths.
  for (const cli of clis) await _ensureInstalledIn(cli);
}

export async function _ensureInstalledIn(cli: string): Promise<void> {
  let installed = "";
  try {
    installed = (await run(`"${cli}" --list-extensions`)).stdout;
  } catch {
    logger.warn({ cli }, "Could not check installed extensions");
  }

  if (installed.includes(EXTENSION_ID)) {
    logger.info({ cli }, "Walkthrough bridge extension already installed");
  } else {
    try {
      await run(`"${cli}" --install-extension "${VSIX_PATH}"`);
      logger.info({ cli }, "Installed walkthrough bridge extension");
    } catch (error) {
      logger.error({ cli, err: error }, "Failed to install extension");
      return;
    }
  }

  if (installed.includes(OLD_EXTENSION_ID)) {
    try {
      await run(`"${cli}" --uninstall-extension ${OLD_EXTENSION_ID}`);
      logger.info({ cli }, "Removed the old copy of the extension");
    } catch (error) {
      logger.error({ cli, err: error }, "Failed to remove the old extension");
    }
  }
}

type BridgeResult = Record<string, unknown>;

export let bridgeAvailable: boolean | null = null;
let tourSocket: string | null = null;
let hasToured = false; // whether this session has started a tour of its own
let readingSocket: string | null = null; // the window that last read something out
let shownSockets: string[] = []; // windows shown in since the last clear, latest first
let rootDirs: string[] = [];

export function resetBridgeState(): void {
  bridgeAvailable = null;
  tourSocket = null;
  hasToured = false;
  readingSocket = null;
  shownSockets = [];
  rootDirs = [];
}

export function setRoots(dirs: string[]): void {
  rootDirs = dirs;
}

// For testing: pin the window that showed something last
export function _setSocketPath(path: string): void {
  shownSockets = [path];
}

const NO_SOCKET_ERROR =
  "No walkthrough bridge socket found. Make sure VS Code is open with a workspace.";
const UNREACHABLE_ERROR =
  "Could not reach VS Code. Make sure VS Code is open and reload the window if you just installed mcp-walkthrough.";

// No endpoint waits for narration to finish, so a window this slow is frozen.
const REQUEST_TIMEOUT_MS = 10_000;
// For windows that are only asked along the way, so they can't hold up the rest.
const SIDE_REQUEST_TIMEOUT_MS = 1_000;

// What connecting to a socket fails with when none of the user's windows listen
// on it: a regular file, a file removed since it was listed, one a crashed
// window left behind, or another user's window.
// Bun reports all of these as FailedToOpenSocket rather than the errno.
const DEAD_SOCKET_CODES = new Set([
  "ENOTSOCK",
  "ENOENT",
  "ECONNREFUSED",
  "EACCES",
  "FailedToOpenSocket",
]);

function findSockets(
  endpoint: string,
  files: string[],
): {
  searched: string[];
  candidates: string[];
} {
  // A window only shows files in its own folders, so no other window is tried.
  // A tour prefers a window that holds every step over the one nearest its first.
  if (files.length > 0) {
    const dirs = files.map((file) => dirname(file));
    const perFile = dirs.map((dir) => socketCandidates([dir]));
    const nearest = perFile.flat();
    const holdingAll = nearest.filter((path) =>
      perFile.every((sockets) => sockets.includes(path)),
    );
    return {
      searched: [...new Set(dirs)],
      candidates: [...new Set([...holdingAll, ...nearest])],
    };
  }

  // The server's own working directory comes last, because it is often not the
  // workspace at all (Cursor starts global MCP servers in the home directory).
  const dirs: string[] = [];
  const workspace = process.env.WALKTHROUGH_WORKSPACE;
  if (workspace) dirs.push(workspace);
  dirs.push(...rootDirs, process.cwd());

  const project = socketCandidates(dirs);
  const shown = shownSockets.filter((path) => existsSync(path));
  // The user selects code in their project's window, wherever files were shown.
  const candidates =
    endpoint === "/selection" ? [...project, ...shown] : [...shown, ...project];
  return {
    searched: [...new Set(dirs)],
    candidates: [...new Set(candidates)],
  };
}

// Resolves null when nothing listens on the socket, so the next one can be
// tried. Any other failure is returned rather than retried elsewhere, since
// the window may already have acted on the request.
function requestSocket(
  socketPath: string,
  endpoint: string,
  body: string,
  timeout = REQUEST_TIMEOUT_MS,
): Promise<BridgeResult | null> {
  return new Promise((resolve) => {
    const req = http.request(
      {
        socketPath,
        agent: false,
        signal: AbortSignal.timeout(timeout),
        path: endpoint,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body),
        },
      },
      (res) => {
        bridgeAvailable = true;
        json(res).then(
          (result) => resolve(result as BridgeResult),
          () => resolve({ ok: false, error: "Invalid response from bridge" }),
        );
      },
    );

    req.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code && DEAD_SOCKET_CODES.has(error.code)) {
        resolve(null);
        return;
      }
      resolve({
        ok: false,
        error: UNREACHABLE_ERROR,
        unreachable: [socketPath],
      });
    });

    req.write(body);
    req.end();
  });
}

// Two tours would narrate over each other, so one in another window is stopped.
async function replaceTour(socketPath: string): Promise<void> {
  const previous = tourSocket;
  tourSocket = socketPath;
  hasToured = true;
  if (!previous || previous === socketPath) return;
  await requestSocket(
    previous,
    "/walkthrough/navigate",
    JSON.stringify({ action: "stop" }),
    SIDE_REQUEST_TIMEOUT_MS,
  );
}

// Two windows would read over each other, so the other one is told to be quiet.
async function readOnlyIn(socketPath: string): Promise<BridgeResult | null> {
  const previous = readingSocket;
  readingSocket = socketPath;
  if (!previous || previous === socketPath) return null;
  return requestSocket(previous, "/quiet", "{}", SIDE_REQUEST_TIMEOUT_MS);
}

async function socketRequest(
  endpoint: string,
  data: Record<string, unknown> = {},
  files: string[] = [],
): Promise<BridgeResult> {
  const { searched, candidates } = findSockets(endpoint, files);
  const body = JSON.stringify(data);
  let noSelection: BridgeResult | null = null;

  for (const socketPath of candidates) {
    const result = await requestSocket(socketPath, endpoint, body);
    if (!result) continue;
    if (endpoint === "/selection" && result.error) {
      noSelection ??= result;
      continue;
    }
    if (files.length > 0 && !result.error) {
      const others = shownSockets.filter((path) => path !== socketPath);
      shownSockets = [socketPath, ...others];
      if (endpoint === "/walkthrough") {
        await Promise.all([replaceTour(socketPath), readOnlyIn(socketPath)]);
      } else if (endpoint === "/explain") {
        const quieted = await readOnlyIn(socketPath);
        if (quieted?.pausedTour) result.pausedTour = true;
      }
    }
    return result;
  }
  if (noSelection) return noSelection;

  if (candidates.length > 0) {
    return {
      ok: false,
      error: UNREACHABLE_ERROR,
      searched,
      unreachable: candidates,
      hint: "These sockets exist but nothing answers on them, which is what a closed or crashed editor window leaves behind. Reload the editor window to restart the bridge.",
    };
  }

  const otherSockets = allBridgeSockets().length;
  const elsewhere =
    otherSockets > 0
      ? `${otherSockets} other bridge socket(s) exist, but none for these folders. `
      : "";
  return {
    ok: false,
    error: NO_SOCKET_ERROR,
    searched,
    otherSockets,
    hint: `${elsewhere}The bridge finds an editor window by its workspace folders. To show a file, pass its absolute path and open a folder that contains it in the editor. For anything else, set WALKTHROUGH_WORKSPACE to an open folder in the MCP server's env.`,
  };
}

// A tour can come from another session, or from this server before a restart.
// Its window need not be the one used last, so they are all asked.
async function findTour(): Promise<string | null> {
  const endpoint = "/walkthrough/status";
  const { candidates } = findSockets(endpoint, []);
  const statuses = await Promise.all(
    candidates.map((path) =>
      requestSocket(path, endpoint, "{}", SIDE_REQUEST_TIMEOUT_MS),
    ),
  );
  return candidates.find((_, index) => statuses[index]?.active) ?? null;
}

// Any other window would report on, or stop, a tour that isn't this one.
async function tourRequest(
  endpoint: string,
  data: Record<string, unknown> = {},
): Promise<BridgeResult> {
  // Once this session's own tour is over, another one's is none of its business.
  const asked = tourSocket ?? (hasToured ? null : await findTour());
  if (!asked) return socketRequest(endpoint, data);
  const result = await requestSocket(asked, endpoint, JSON.stringify(data));
  const ended = !result || result.stopped || result.active === false;
  // A new tour may have started in another window in the meantime.
  if (ended && tourSocket === asked) tourSocket = null;
  const goesOn = endpoint === "/walkthrough/navigate" && result?.active;
  if (goesOn && !result.paused) await readOnlyIn(asked);
  return (
    result ?? {
      ok: false,
      error: "No walkthrough is running. The window that had it was closed.",
    }
  );
}

export async function checkBridge(): Promise<boolean> {
  const result = await socketRequest("/ping");
  bridgeAvailable = result.ok === true;
  logger.info({ bridgeAvailable }, "Bridge status");
  return bridgeAvailable;
}

export function isBridgeAvailable(): boolean {
  return bridgeAvailable === true;
}

export async function openFile(
  file: string,
  line: number,
  endLine?: number,
  startChar?: number,
  endChar?: number,
): Promise<BridgeResult> {
  return socketRequest("/open", { file, line, endLine, startChar, endChar }, [
    file,
  ]);
}

export async function showHighlight(
  file: string,
  line: number,
  endLine: number | undefined,
  explanation: string,
  title?: string,
): Promise<BridgeResult> {
  return socketRequest(
    "/highlight",
    { file, line, endLine, explanation, title },
    [file],
  );
}

export async function showExplanation(
  file: string,
  line: number,
  endLine: number | undefined,
  explanation: string,
  title?: string,
  startChar?: number,
  endChar?: number,
  highlights?: { line: number; endLine?: number; narration: string }[],
): Promise<BridgeResult> {
  return socketRequest(
    "/explain",
    {
      file,
      line,
      endLine,
      explanation,
      title,
      startChar,
      endChar,
      highlights,
    },
    [file],
  );
}

export async function clearExplanations(): Promise<BridgeResult> {
  const shown = shownSockets.filter((path) => existsSync(path));
  shownSockets = shown.slice(0, 1);
  // If this session has shown nothing, the bubble is from another one.
  const { candidates } = findSockets("/clear", []);
  const windows = new Set(shown.length > 0 ? shown : candidates);
  // A running tour opens new bubbles after a clear, so its window stays included.
  if (tourSocket) windows.add(tourSocket);
  const results = await Promise.all(
    [...windows].map((path) => requestSocket(path, "/clear", "{}")),
  );
  return results.find((result) => result?.ok) ?? socketRequest("/clear");
}

export interface WalkthroughHighlight {
  line: number;
  endLine?: number;
  narration: string;
}

export interface WalkthroughStep {
  file: string;
  line: number;
  endLine?: number;
  explanation?: string;
  title?: string;
  highlights?: WalkthroughHighlight[];
}

export async function startWalkthrough(
  steps: WalkthroughStep[],
  autoplay?: boolean,
  delayMs?: number,
): Promise<BridgeResult> {
  return socketRequest(
    "/walkthrough",
    { steps, autoplay, delayMs },
    steps.map((step) => step.file),
  );
}

export async function navigateWalkthrough(
  action: string,
  step?: number,
): Promise<BridgeResult> {
  return tourRequest("/walkthrough/navigate", { action, step });
}

export async function getWalkthroughStatus(): Promise<BridgeResult> {
  return tourRequest("/walkthrough/status");
}

export async function getSelection(): Promise<BridgeResult> {
  return socketRequest("/selection");
}
