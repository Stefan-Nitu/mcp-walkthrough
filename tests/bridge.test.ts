import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  _setSocketPath,
  checkBridge,
  clearExplanations,
  getSelection,
  getWalkthroughStatus,
  isBridgeAvailable,
  navigateWalkthrough,
  openFile,
  resetBridgeState,
  setRoots,
  showExplanation,
  startWalkthrough,
} from "../src/bridge";
import { socketPathForDir } from "../src/socket";
import { openBridgeSocket } from "../vscode-extension/src/bridge-sockets";

const TEST_DIR = `/tmp/walkthrough-bridge-test-${process.pid}`;
const SOCKET_PATH = socketPathForDir(TEST_DIR);

let testServer: http.Server;
let lastRequest: { url: string; body: Record<string, unknown> } | null = null;
let serverResponse: Record<string, unknown> = { ok: true };

function startTestServer(): Promise<void> {
  return new Promise((resolve) => {
    testServer = http.createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      lastRequest = {
        url: req.url || "",
        body: body ? JSON.parse(body) : {},
      };
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(serverResponse));
    });
    testServer.listen(SOCKET_PATH, resolve);
  });
}

function stopTestServer(): Promise<void> {
  return new Promise((resolve) => {
    testServer?.close(() => {
      rmSync(SOCKET_PATH, { force: true });
      resolve();
    });
  });
}

// Discovery also walks up from the working directory and reads
// WALKTHROUGH_WORKSPACE, so each test runs from an empty directory with the
// variable unset, where no real editor window can answer.
const originalCwd = process.cwd();
const originalWorkspace = process.env.WALKTHROUGH_WORKSPACE;
let scratchDir: string;

beforeEach(async () => {
  scratchDir = mkdtempSync(join(tmpdir(), "walkthrough-cwd-"));
  process.chdir(scratchDir);
  delete process.env.WALKTHROUGH_WORKSPACE;
  resetBridgeState();
  lastRequest = null;
  serverResponse = { ok: true };
  await startTestServer();
  _setSocketPath(SOCKET_PATH);
});

afterEach(async () => {
  await stopTestServer();
  process.chdir(originalCwd);
  rmSync(scratchDir, { recursive: true, force: true });
  if (originalWorkspace === undefined) {
    delete process.env.WALKTHROUGH_WORKSPACE;
  } else {
    process.env.WALKTHROUGH_WORKSPACE = originalWorkspace;
  }
});

describe("checkBridge", () => {
  test("returns true when bridge responds ok", async () => {
    // Arrange
    serverResponse = { ok: true };

    // Act
    const result = await checkBridge();

    // Assert
    expect(result).toBe(true);
    expect(isBridgeAvailable()).toBe(true);
  });

  test("returns false when bridge is unreachable", async () => {
    // Arrange
    await stopTestServer();
    _setSocketPath("/tmp/nonexistent-socket.sock");

    // Act
    const result = await checkBridge();

    // Assert
    expect(result).toBe(false);
    expect(isBridgeAvailable()).toBe(false);

    // Restart for afterEach cleanup
    await startTestServer();
    _setSocketPath(SOCKET_PATH);
  });

  test("returns false when bridge responds without ok", async () => {
    // Arrange
    serverResponse = { error: "something" };

    // Act
    const result = await checkBridge();

    // Assert
    expect(result).toBe(false);
  });
});

describe("bridge unavailable", () => {
  test("all tools return error when bridge is down", async () => {
    // Arrange
    await stopTestServer();
    _setSocketPath("/tmp/nonexistent-socket.sock");

    // Act
    const results = await Promise.all([
      openFile("/test.ts", 1),
      showExplanation("/test.ts", 1, 5, "explanation"),
      clearExplanations(),
      startWalkthrough([{ file: "/test.ts", line: 1, explanation: "test" }]),
      navigateWalkthrough("next"),
      getWalkthroughStatus(),
      getSelection(),
    ]);

    // Assert
    for (const result of results) {
      expect(result.ok).toBe(false);
      expect(typeof result.error).toBe("string");
    }

    // Restart for afterEach cleanup
    await startTestServer();
    _setSocketPath(SOCKET_PATH);
  });

  test("retries on each call instead of caching failure", async () => {
    // Arrange - bridge down
    await stopTestServer();
    _setSocketPath("/tmp/nonexistent-socket.sock");
    await openFile("/test.ts", 1);

    // Act - bridge comes back
    await startTestServer();
    _setSocketPath(SOCKET_PATH);
    serverResponse = { ok: true };
    const result = await openFile("/test.ts", 1);

    // Assert
    expect(result.ok).toBe(true);
  });
});

describe("bridge available", () => {
  test("openFile sends correct request", async () => {
    // Arrange
    serverResponse = { ok: true };

    // Act
    const result = await openFile("/src/index.ts", 10, 20);

    // Assert
    expect(result).toEqual({ ok: true });
    expect(lastRequest?.url).toBe("/open");
    expect(lastRequest?.body).toEqual({
      file: "/src/index.ts",
      line: 10,
      endLine: 20,
    });
  });

  test("showExplanation sends correct request", async () => {
    // Arrange
    serverResponse = { ok: true };

    // Act
    const result = await showExplanation(
      "/src/index.ts",
      5,
      10,
      "## Explanation",
      "Step 1",
    );

    // Assert
    expect(result).toEqual({ ok: true });
    expect(lastRequest?.url).toBe("/explain");
    expect(lastRequest?.body.explanation).toBe("## Explanation");
    expect(lastRequest?.body.title).toBe("Step 1");
  });

  test("startWalkthrough sends steps with autoplay config", async () => {
    // Arrange
    serverResponse = { active: true, currentStep: 0, totalSteps: 2 };
    const steps = [
      { file: "/a.ts", line: 1, explanation: "First" },
      {
        file: "/b.ts",
        line: 5,
        endLine: 10,
        explanation: "Second",
        title: "Step 2",
      },
    ];

    // Act
    const result = await startWalkthrough(steps, true, 3000);

    // Assert
    expect(result.active).toBe(true);
    expect(result.totalSteps).toBe(2);
    expect(lastRequest?.url).toBe("/walkthrough");
    expect(lastRequest?.body.steps).toHaveLength(2);
    expect(lastRequest?.body.autoplay).toBe(true);
    expect(lastRequest?.body.delayMs).toBe(3000);
  });

  test("navigateWalkthrough sends action", async () => {
    // Arrange
    serverResponse = { active: true, currentStep: 1, totalSteps: 3 };

    // Act
    const result = await navigateWalkthrough("next");

    // Assert
    expect(result.currentStep).toBe(1);
    expect(lastRequest?.url).toBe("/walkthrough/navigate");
    expect(lastRequest?.body.action).toBe("next");
  });

  test("navigateWalkthrough goto sends step index", async () => {
    // Arrange
    serverResponse = { active: true, currentStep: 5, totalSteps: 10 };

    // Act
    const result = await navigateWalkthrough("goto", 5);

    // Assert
    expect(result.currentStep).toBe(5);
    expect(lastRequest?.url).toBe("/walkthrough/navigate");
    expect(lastRequest?.body.action).toBe("goto");
    expect(lastRequest?.body.step).toBe(5);
  });

  test("getSelection returns selection data", async () => {
    // Arrange
    serverResponse = {
      ok: true,
      file: "/src/index.ts",
      line: 5,
      endLine: 8,
      text: "const x = 1;",
    };

    // Act
    const result = await getSelection();

    // Assert
    expect(result.ok).toBe(true);
    expect(result.file).toBe("/src/index.ts");
    expect(result.text).toBe("const x = 1;");
  });
});

describe("bridge connection loss and recovery", () => {
  test("returns error on failure but recovers when bridge comes back", async () => {
    // Arrange
    serverResponse = { ok: true };
    await checkBridge();
    expect(isBridgeAvailable()).toBe(true);

    // Act - bridge goes down
    await stopTestServer();
    _setSocketPath("/tmp/nonexistent-socket.sock");
    const failResult = await openFile("/test.ts", 1);

    // Assert - fails
    expect(failResult.ok).toBe(false);

    // Act - bridge comes back
    await startTestServer();
    _setSocketPath(SOCKET_PATH);
    serverResponse = { ok: true };
    const successResult = await openFile("/test.ts", 1);

    // Assert - recovers
    expect(successResult.ok).toBe(true);
  });
});

describe("finding the editor window", () => {
  interface FakeWindow {
    requests: string[];
    tour: { running: boolean };
    close(): Promise<void>;
  }

  const windows: FakeWindow[] = [];
  const plantedFiles: string[] = [];

  // Listens the way the extension does, and names its first folder in every
  // reply, so a test can tell which window answered.
  async function openWindow(
    workspace: string,
    ...otherFolders: string[]
  ): Promise<FakeWindow> {
    const requests: string[] = [];
    const tour = { running: false };
    const socket = await openBridgeSocket(workspace, async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      requests.push(req.url || "");
      if (req.url === "/walkthrough") tour.running = true;
      if (JSON.parse(body).action === "stop") tour.running = false;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, window: workspace }));
    });
    socket.linkFolders(otherFolders);
    const window: FakeWindow = {
      requests,
      tour,
      close: async () => socket.close(),
    };
    windows.push(window);
    return window;
  }

  function tourOf(...files: string[]) {
    return files.map((file) => ({ file, line: 1, explanation: "x" }));
  }

  // A socket file with nothing listening, as a crashed window leaves behind.
  function plantStaleSocket(workspace: string): string {
    const socketPath = socketPathForDir(workspace);
    writeFileSync(socketPath, "");
    plantedFiles.push(socketPath);
    return socketPath;
  }

  beforeEach(() => {
    resetBridgeState();
  });

  afterEach(async () => {
    for (const window of windows.splice(0)) await window.close();
    for (const path of plantedFiles.splice(0)) rmSync(path, { force: true });
  });

  test("finds the window from the file being shown when the server runs elsewhere", async () => {
    // Arrange
    const workspace = `${TEST_DIR}-ws-a`;
    const window = await openWindow(workspace);

    // Act
    const result = await openFile(`${workspace}/src/index.ts`, 3);

    // Assert
    expect(result).toEqual({ ok: true, window: workspace });
    expect(window.requests).toEqual(["/open"]);
  });

  test("sends each request to the window whose folder holds the file", async () => {
    // Arrange
    const workspaceA = `${TEST_DIR}-ws-a`;
    const workspaceB = `${TEST_DIR}-ws-b`;
    await openWindow(workspaceA);
    await openWindow(workspaceB);

    // Act
    const inB = await showExplanation(`${workspaceB}/lib/b.ts`, 1, 2, "B");
    const inA = await openFile(`${workspaceA}/src/a.ts`, 1);

    // Assert
    expect(inB.window).toBe(workspaceB);
    expect(inA.window).toBe(workspaceA);
  });

  test("starts a tour in the window that holds its files", async () => {
    // Arrange
    const workspaceA = `${TEST_DIR}-ws-a`;
    const workspaceB = `${TEST_DIR}-ws-b`;
    await openWindow(workspaceA);
    const windowB = await openWindow(workspaceB);

    // Act
    const result = await startWalkthrough([
      { file: `${workspaceB}/one.ts`, line: 1, explanation: "one" },
      { file: `${workspaceB}/two.ts`, line: 1, explanation: "two" },
    ]);

    // Assert
    expect(result.window).toBe(workspaceB);
    expect(windowB.requests).toEqual(["/walkthrough"]);
  });

  test("sends a tour to the window that holds every step, not the one nearest its first", async () => {
    // Arrange
    const outer = `${TEST_DIR}-ws-a`;
    const inner = `${outer}/packages/app`;
    await openWindow(outer);
    await openWindow(inner);

    // Act
    const result = await startWalkthrough(
      tourOf(`${inner}/src/x.ts`, `${outer}/README.md`),
    );

    // Assert
    expect(result.window).toBe(outer);
  });

  test("keeps tour controls on the tour's window after showing a file in another", async () => {
    // Arrange
    const workspaceA = `${TEST_DIR}-ws-a`;
    const workspaceB = `${TEST_DIR}-ws-b`;
    const windowA = await openWindow(workspaceA);
    await openWindow(workspaceB);
    await startWalkthrough(
      tourOf(`${workspaceA}/one.ts`, `${workspaceA}/two.ts`),
    );
    await openFile(`${workspaceB}/b.ts`, 1);

    // Act
    const navigated = await navigateWalkthrough("next");
    const status = await getWalkthroughStatus();

    // Assert
    expect(navigated.window).toBe(workspaceA);
    expect(status.window).toBe(workspaceA);
    expect(windowA.requests).toEqual([
      "/walkthrough",
      "/walkthrough/navigate",
      "/walkthrough/status",
    ]);
  });

  test("stops the running tour when the next one starts in another window", async () => {
    // Arrange
    const workspaceA = `${TEST_DIR}-ws-a`;
    const workspaceB = `${TEST_DIR}-ws-b`;
    const windowA = await openWindow(workspaceA);
    const windowB = await openWindow(workspaceB);
    await startWalkthrough(
      tourOf(`${workspaceA}/one.ts`, `${workspaceA}/two.ts`),
    );

    // Act
    await startWalkthrough(
      tourOf(`${workspaceB}/one.ts`, `${workspaceB}/two.ts`),
    );

    // Assert
    expect(windowA.tour.running).toBe(false);
    expect(windowB.tour.running).toBe(true);
  });

  test("sends a tour to the window with all of its folders, not one that only has the first", async () => {
    // Arrange
    const folderA = `${TEST_DIR}-ws-a`;
    const folderB = `${TEST_DIR}-ws-b`;
    await openWindow(folderA, folderB);
    const onlyB = await openWindow(folderB);

    // Act
    const result = await startWalkthrough(
      tourOf(`${folderB}/one.ts`, `${folderA}/two.ts`),
    );

    // Assert
    expect(result.window).toBe(folderA);
    expect(onlyB.requests).toEqual([]);
  });

  test("keeps the next tour running when the same window answers for both folders", async () => {
    // Arrange
    const folderA = `${TEST_DIR}-ws-a`;
    const folderB = `${TEST_DIR}-ws-b`;
    const { tour } = await openWindow(folderA, folderB);
    await startWalkthrough(tourOf(`${folderA}/one.ts`, `${folderA}/two.ts`));

    // Act
    await startWalkthrough(tourOf(`${folderB}/one.ts`, `${folderB}/two.ts`));

    // Assert
    expect(tour.running).toBe(true);
  });

  test("leaves another window's tour alone once the tour's own window has closed", async () => {
    // Arrange
    const workspaceA = `${TEST_DIR}-ws-a`;
    const workspaceB = `${TEST_DIR}-ws-b`;
    const windowA = await openWindow(workspaceA);
    const windowB = await openWindow(workspaceB);
    process.env.WALKTHROUGH_WORKSPACE = workspaceB;
    await startWalkthrough(
      tourOf(`${workspaceA}/one.ts`, `${workspaceA}/two.ts`),
    );
    await windowA.close();

    // Act
    const result = await navigateWalkthrough("stop");

    // Assert
    expect(result.ok).toBe(false);
    expect(windowB.requests).toEqual([]);
  });

  test("reads the selection from the project's window, not the last one shown to", async () => {
    // Arrange
    const project = `${TEST_DIR}-ws-a`;
    const other = `${TEST_DIR}-ws-b`;
    await openWindow(project);
    await openWindow(other);
    setRoots([project]);
    await openFile(`${other}/b.ts`, 1);

    // Act
    const result = await getSelection();

    // Assert
    expect(result.window).toBe(project);
  });

  test("clears bubbles in every window that showed something", async () => {
    // Arrange
    const workspaceA = `${TEST_DIR}-ws-a`;
    const workspaceB = `${TEST_DIR}-ws-b`;
    const windowA = await openWindow(workspaceA);
    const windowB = await openWindow(workspaceB);
    await showExplanation(`${workspaceA}/a.ts`, 1, 2, "A");
    await showExplanation(`${workspaceB}/b.ts`, 1, 2, "B");

    // Act
    await clearExplanations();

    // Assert
    expect(windowA.requests).toContain("/clear");
    expect(windowB.requests).toContain("/clear");
  });

  test("prefers the client's roots over a window that has only answered a ping", async () => {
    // Arrange
    const project = `${TEST_DIR}-ws-a`;
    await openWindow(project);
    await openWindow(process.cwd());
    await checkBridge();
    setRoots([project]);

    // Act
    const result = await getWalkthroughStatus();

    // Assert
    expect(result.window).toBe(project);
  });

  test("skips a stale socket and tries the next window", async () => {
    // Arrange
    const workspace = `${TEST_DIR}-ws-a`;
    await openWindow(workspace);
    plantStaleSocket(`${workspace}/packages/app`);

    // Act
    const result = await openFile(`${workspace}/packages/app/src/x.ts`, 1);

    // Assert
    expect(result).toEqual({ ok: true, window: workspace });
  });

  test("uses WALKTHROUGH_WORKSPACE when the request names no file", async () => {
    // Arrange
    const workspace = `${TEST_DIR}-ws-a`;
    await openWindow(workspace);
    process.env.WALKTHROUGH_WORKSPACE = workspace;

    // Act
    const result = await navigateWalkthrough("next");

    // Assert
    expect(result.window).toBe(workspace);
  });

  test("uses the MCP client's roots when the request names no file", async () => {
    // Arrange
    const workspace = `${TEST_DIR}-ws-a`;
    await openWindow(workspace);
    setRoots([workspace]);

    // Act
    const result = await getWalkthroughStatus();

    // Assert
    expect(result.window).toBe(workspace);
  });

  test("says where it looked when no window matches", async () => {
    // Arrange
    const file = "/nowhere/project/src/x.ts";

    // Act
    const result = await openFile(file, 1);

    // Assert
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/No walkthrough bridge socket found/);
    expect(result.searched).toContain("/nowhere/project/src");
    expect(result.searched).toContain(process.cwd());
    expect(typeof result.otherSockets).toBe("number");
    expect(result.hint).toMatch(/WALKTHROUGH_WORKSPACE/);
  });

  test("names the sockets it found but could not reach", async () => {
    // Arrange
    const workspace = `${TEST_DIR}-ws-stale`;
    const stale = plantStaleSocket(workspace);

    // Act
    const result = await openFile(`${workspace}/x.ts`, 1);

    // Assert
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/Could not reach VS Code/);
    expect(result.unreachable).toEqual([stale]);
  });
});
