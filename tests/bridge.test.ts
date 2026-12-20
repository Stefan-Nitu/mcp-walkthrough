import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as http from "node:http";
import * as net from "node:net";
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
const FILE = `${TEST_DIR}/test.ts`;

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
      openFile(FILE, 1),
      showExplanation(FILE, 1, 5, "explanation"),
      clearExplanations(),
      startWalkthrough([{ file: FILE, line: 1, explanation: "test" }]),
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
    await openFile(FILE, 1);

    // Act - bridge comes back
    await startTestServer();
    _setSocketPath(SOCKET_PATH);
    serverResponse = { ok: true };
    const result = await openFile(FILE, 1);

    // Assert
    expect(result.ok).toBe(true);
  });
});

describe("bridge available", () => {
  test("openFile sends correct request", async () => {
    // Arrange
    serverResponse = { ok: true };

    // Act
    const result = await openFile(FILE, 10, 20);

    // Assert
    expect(result).toEqual({ ok: true });
    expect(lastRequest?.url).toBe("/open");
    expect(lastRequest?.body).toEqual({
      file: FILE,
      line: 10,
      endLine: 20,
    });
  });

  test("showExplanation sends correct request", async () => {
    // Arrange
    serverResponse = { ok: true };

    // Act
    const result = await showExplanation(
      FILE,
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
      { file: `${TEST_DIR}/a.ts`, line: 1, explanation: "First" },
      {
        file: `${TEST_DIR}/b.ts`,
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
    const failResult = await openFile(FILE, 1);

    // Assert - fails
    expect(failResult.ok).toBe(false);

    // Act - bridge comes back
    await startTestServer();
    _setSocketPath(SOCKET_PATH);
    serverResponse = { ok: true };
    const successResult = await openFile(FILE, 1);

    // Assert - recovers
    expect(successResult.ok).toBe(true);
  });
});

describe("finding the editor window", () => {
  interface FakeWindow {
    requests: string[];
    tour: { running: boolean };
    markUsed(): void;
    close(): Promise<void>;
  }

  const windows: { close(): Promise<void> }[] = [];
  const plantedFiles: string[] = [];

  // Listens the way the extension does, and names its first folder in every
  // reply, so a test can tell which window answered.
  async function openWindow(
    workspace: string,
    { selection = true, otherFolders = [] as string[] } = {},
  ): Promise<FakeWindow> {
    const requests: string[] = [];
    const tour = { running: false };
    const socket = await openBridgeSocket(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      requests.push(req.url || "");
      const reply: Record<string, unknown> = { ok: true, window: workspace };
      if (req.url === "/walkthrough") tour.running = true;
      if (JSON.parse(body).action === "stop") {
        tour.running = false;
        reply.stopped = true;
      } else if (req.url?.startsWith("/walkthrough")) {
        reply.active = tour.running;
      }
      if (req.url === "/quiet") reply.pausedTour = tour.running;
      if (req.url === "/selection" && !selection) {
        reply.ok = false;
        reply.error = "No selection";
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(reply));
    });
    socket.linkFolders([workspace, ...otherFolders]);
    const window: FakeWindow = {
      requests,
      tour,
      markUsed: socket.markUsed,
      close: async () => socket.close(),
    };
    windows.push(window);
    return window;
  }

  // A window whose replies are written by hand, to send broken ones or none.
  function openRawWindow(
    workspace: string,
    onRequest: (socket: net.Socket) => void,
  ): Promise<void> {
    const socketPath = socketPathForDir(workspace);
    const server = net.createServer((socket) => {
      socket.on("error", () => {});
      socket.once("data", () => onRequest(socket));
    });
    windows.push({
      close: () =>
        new Promise((done) => {
          server.close(() => {
            rmSync(socketPath, { force: true });
            done();
          });
        }),
    });
    return new Promise((resolve) => server.listen(socketPath, resolve));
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
    await openWindow(folderA, { otherFolders: [folderB] });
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
    const { tour } = await openWindow(folderA, { otherFolders: [folderB] });
    await startWalkthrough(tourOf(`${folderA}/one.ts`, `${folderA}/two.ts`));

    // Act
    await startWalkthrough(tourOf(`${folderB}/one.ts`, `${folderB}/two.ts`));

    // Assert
    expect(tour.running).toBe(true);
  });

  test("leaves one tour running, and within reach, when two start at the same time", async () => {
    // Arrange
    const workspaceA = `${TEST_DIR}-ws-a`;
    const workspaceB = `${TEST_DIR}-ws-b`;
    const { tour: tourA } = await openWindow(workspaceA);
    const { tour: tourB } = await openWindow(workspaceB);

    // Act
    await Promise.all([
      startWalkthrough(tourOf(`${workspaceA}/one.ts`, `${workspaceA}/two.ts`)),
      startWalkthrough(tourOf(`${workspaceB}/one.ts`, `${workspaceB}/two.ts`)),
    ]);
    const running = [tourA.running, tourB.running].filter(Boolean).length;
    await navigateWalkthrough("stop");

    // Assert
    expect(running).toBe(1);
    expect([tourA.running, tourB.running]).toEqual([false, false]);
  });

  test("leaves the running tour alone when the next one is refused", async () => {
    // Arrange
    const workspaceA = `${TEST_DIR}-ws-a`;
    const workspaceB = `${TEST_DIR}-ws-b`;
    const windowA = await openWindow(workspaceA);
    const refusal = JSON.stringify({ error: "File path outside workspace" });
    await openRawWindow(workspaceB, (socket) => {
      socket.end(
        `HTTP/1.1 200 OK\r\nContent-Length: ${refusal.length}\r\n\r\n${refusal}`,
      );
    });
    await startWalkthrough(
      tourOf(`${workspaceA}/one.ts`, `${workspaceA}/two.ts`),
    );

    // Act
    await startWalkthrough(tourOf(`${workspaceB}/one.ts`, "/nowhere/two.ts"));
    const status = await getWalkthroughStatus();

    // Assert
    expect(windowA.tour.running).toBe(true);
    expect(status).toEqual({ ok: true, window: workspaceA, active: true });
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

  test("reports on the project's window again once the closed tour window is forgotten", async () => {
    // Arrange
    const project = `${TEST_DIR}-ws-a`;
    const other = `${TEST_DIR}-ws-b`;
    await openWindow(project);
    const tourWindow = await openWindow(other);
    setRoots([project]);
    await startWalkthrough(tourOf(`${other}/one.ts`, `${other}/two.ts`));
    await tourWindow.close();

    // Act
    const first = await getWalkthroughStatus();
    const second = await getWalkthroughStatus();

    // Assert
    expect(first.ok).toBe(false);
    expect(first.error).toMatch(/No walkthrough is running/);
    expect(second).toEqual({ ok: true, window: project, active: false });
  });

  test("leaves a tour that another session started in the same window after its own ended", async () => {
    // Arrange
    const workspaceA = `${TEST_DIR}-ws-a`;
    const workspaceB = `${TEST_DIR}-ws-b`;
    const windowA = await openWindow(workspaceA);
    await openWindow(workspaceB);
    await startWalkthrough(
      tourOf(`${workspaceA}/one.ts`, `${workspaceA}/two.ts`),
    );
    await navigateWalkthrough("stop");
    windowA.tour.running = true;

    // Act
    await startWalkthrough(
      tourOf(`${workspaceB}/one.ts`, `${workspaceB}/two.ts`),
    );

    // Assert
    expect(windowA.tour.running).toBe(true);
  });

  test("leaves the running tour alone when no open window holds the next one's files", async () => {
    // Arrange
    const open = `${TEST_DIR}-ws-a`;
    const crashed = `${TEST_DIR}-ws-stale`;
    const window = await openWindow(open);
    plantStaleSocket(crashed);
    await startWalkthrough(tourOf(`${open}/one.ts`, `${open}/two.ts`));

    // Act
    const results = [
      await startWalkthrough(tourOf(`${crashed}/one.ts`, `${crashed}/two.ts`)),
      await startWalkthrough(tourOf("/nowhere/one.ts", "/nowhere/two.ts")),
    ];

    // Assert
    expect(results.map((result) => result.ok)).toEqual([false, false]);
    expect(window.tour.running).toBe(true);
    expect(window.requests).toEqual(["/walkthrough"]);
  });

  test("does not repeat a request in another window when the connection drops", async () => {
    // Arrange
    const outer = `${TEST_DIR}-ws-a`;
    const inner = `${outer}/packages/app`;
    const window = await openWindow(outer);
    await openRawWindow(inner, (socket) => socket.destroy());

    // Act
    const result = await openFile(`${inner}/x.ts`, 1);

    // Assert
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/Could not reach VS Code/);
    expect(window.requests).toEqual([]);
  });

  test("keeps a character intact when a reply arrives split in the middle of it", async () => {
    // Arrange
    const workspace = `${TEST_DIR}-ws-a`;
    const body = Buffer.from(JSON.stringify({ ok: true, text: "é" }));
    const middle = body.indexOf("é") + 1;
    await openRawWindow(workspace, (socket) => {
      socket.write(`HTTP/1.1 200 OK\r\nContent-Length: ${body.length}\r\n\r\n`);
      socket.write(body.subarray(0, middle));
      setTimeout(() => socket.end(body.subarray(middle)), 20);
    });

    // Act
    const result = await openFile(`${workspace}/x.ts`, 1);

    // Assert
    expect(result.text).toBe("é");
  });

  describe("with a frozen window", () => {
    const frozen = `${TEST_DIR}-ws-a`;
    const other = `${TEST_DIR}-ws-b`;

    // Answers until it freezes. Records the limit of each request it ignores.
    async function openFreezingWindow() {
      let isFrozen = false;
      await openRawWindow(frozen, (socket) => {
        const reply =
          'HTTP/1.1 200 OK\r\nContent-Length: 11\r\n\r\n{"ok":true}';
        if (!isFrozen) socket.end(reply);
      });
      const limits: number[] = [];
      const wait = AbortSignal.timeout;
      return {
        limits,
        freeze() {
          isFrozen = true;
          spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
            limits.push(ms);
            return wait.call(AbortSignal, 20);
          });
        },
      };
    }

    afterEach(() => {
      mock.restore();
    });

    test("something new in another window hardly waits for it", async () => {
      // Arrange
      const { limits, freeze } = await openFreezingWindow();
      await openWindow(other);
      await startWalkthrough(tourOf(`${frozen}/one.ts`, `${frozen}/two.ts`));
      freeze();

      // Act
      const result = await startWalkthrough(
        tourOf(`${other}/one.ts`, `${other}/two.ts`),
      );

      // Assert
      const [own, ...toFrozen] = limits;
      expect(result.ok).toBe(true);
      expect(own).toBe(10_000);
      expect(new Set(toFrozen)).toEqual(new Set([1_000]));
    });

    test("looking for a tour hardly waits for it", async () => {
      // Arrange
      const { limits, freeze } = await openFreezingWindow();
      const { tour } = await openWindow(other);
      tour.running = true;
      setRoots([frozen, other]);
      freeze();

      // Act
      const status = await getWalkthroughStatus();

      // Assert
      expect(status).toEqual({ ok: true, window: other, active: true });
      expect(limits).toEqual([1_000, 1_000, 10_000]);
    });
  });

  test("gives up on a window that never answers", async () => {
    // Arrange
    const workspace = `${TEST_DIR}-ws-a`;
    await openRawWindow(workspace, () => {});
    const wait = AbortSignal.timeout;
    const timeout = spyOn(AbortSignal, "timeout").mockImplementation(() =>
      wait.call(AbortSignal, 20),
    );

    // Act
    const result = await openFile(`${workspace}/x.ts`, 1);
    timeout.mockRestore();

    // Assert
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/Could not reach VS Code/);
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

  test("reads the selection from the last window shown to when the project's has none", async () => {
    // Arrange
    const project = `${TEST_DIR}-ws-a`;
    const other = `${TEST_DIR}-ws-b`;
    await openWindow(project, { selection: false });
    await openWindow(other);
    setRoots([project]);
    await openFile(`${other}/b.ts`, 1);

    // Act
    const result = await getSelection();

    // Assert
    expect(result).toEqual({ ok: true, window: other });
  });

  describe("when something is read out in another window", () => {
    const workspaceA = `${TEST_DIR}-ws-a`;
    const workspaceB = `${TEST_DIR}-ws-b`;
    const tourIn = (workspace: string) =>
      startWalkthrough(tourOf(`${workspace}/one.ts`, `${workspace}/two.ts`));
    const explainIn = (workspace: string) =>
      showExplanation(`${workspace}/x.ts`, 1, 2, "x");

    test("an explanation silences the window that was reading", async () => {
      // Arrange
      const windowA = await openWindow(workspaceA);
      const windowB = await openWindow(workspaceB);
      await explainIn(workspaceA);

      // Act
      await explainIn(workspaceB);
      await explainIn(workspaceB);

      // Assert
      expect(windowA.requests).toEqual(["/explain", "/quiet"]);
      expect(windowB.requests).toEqual(["/explain", "/explain"]);
    });

    test("an explanation says whether a tour was paused for it", async () => {
      // Arrange
      await openWindow(workspaceA);
      await openWindow(workspaceB);
      await tourIn(workspaceA);

      // Act
      const during = await explainIn(workspaceB);
      const after = await explainIn(workspaceB);

      // Assert
      expect(during.pausedTour).toBe(true);
      expect(after.pausedTour).toBeUndefined();
    });

    test("a tour silences an explanation", async () => {
      // Arrange
      const windowA = await openWindow(workspaceA);
      await openWindow(workspaceB);
      await explainIn(workspaceA);

      // Act
      await tourIn(workspaceB);

      // Assert
      expect(windowA.requests).toEqual(["/explain", "/quiet"]);
    });

    test("a tour that goes on silences the explanation it was interrupted for", async () => {
      // Arrange
      const windowA = await openWindow(workspaceA);
      const windowB = await openWindow(workspaceB);
      await tourIn(workspaceA);
      await explainIn(workspaceB);

      // Act
      await navigateWalkthrough("resume");

      // Assert
      expect(windowA.requests).toEqual([
        "/walkthrough",
        "/quiet",
        "/walkthrough/navigate",
      ]);
      expect(windowB.requests).toEqual(["/explain", "/quiet"]);
    });

    test("only showing a file leaves it reading", async () => {
      // Arrange
      const windowA = await openWindow(workspaceA);
      await openWindow(workspaceB);
      await explainIn(workspaceA);

      // Act
      await openFile(`${workspaceB}/x.ts`, 1);

      // Assert
      expect(windowA.requests).toEqual(["/explain"]);
    });
  });

  describe("when another session started the tour", () => {
    // Both windows have the project open, and the one without the tour was used
    // last.
    async function openProject() {
      const project = `${TEST_DIR}-ws-a`;
      const touring = await openWindow(project);
      const usedLast = await openWindow(project);
      touring.tour.running = true;
      usedLast.markUsed();
      setRoots([project]);
      return { touring, usedLast };
    }

    test("controls and status find its window", async () => {
      // Arrange
      const { touring } = await openProject();

      // Act
      const status = await getWalkthroughStatus();
      await navigateWalkthrough("stop");

      // Assert
      expect(status.active).toBe(true);
      expect(touring.tour.running).toBe(false);
    });

    test("status says so when there is none", async () => {
      // Arrange
      const { touring } = await openProject();
      touring.tour.running = false;

      // Act
      const status = await getWalkthroughStatus();

      // Assert
      expect(status).toMatchObject({ ok: true, active: false });
    });

    test("it is left alone once this session has had a tour of its own", async () => {
      // Arrange
      const { touring } = await openProject();
      const own = `${TEST_DIR}-ws-b`;
      const ownWindow = await openWindow(own);
      await startWalkthrough(tourOf(`${own}/one.ts`, `${own}/two.ts`));
      ownWindow.tour.running = false; // ended from the editor
      await getWalkthroughStatus();

      // Act
      await navigateWalkthrough("stop");
      await navigateWalkthrough("stop");

      // Assert
      expect(touring.tour.running).toBe(true);
    });

    test("a new tour elsewhere leaves it running", async () => {
      // Arrange
      const { touring } = await openProject();
      const other = `${TEST_DIR}-ws-b`;
      await openWindow(other);
      await getWalkthroughStatus();

      // Act
      await startWalkthrough(tourOf(`${other}/one.ts`, `${other}/two.ts`));

      // Assert
      expect(touring.tour.running).toBe(true);
    });

    test("clearing leaves its window alone if this session showed something itself", async () => {
      // Arrange
      const { touring } = await openProject();
      const other = `${TEST_DIR}-ws-b`;
      await openWindow(other);
      await openFile(`${other}/x.ts`, 1);

      // Act
      await clearExplanations();

      // Assert
      expect(touring.requests).toEqual([]);
    });

    test("clearing reaches every window of the project if it hasn't", async () => {
      // Arrange
      const { touring, usedLast } = await openProject();

      // Act
      const result = await clearExplanations();

      // Assert
      expect(result.ok).toBe(true);
      expect(touring.requests).toEqual(["/clear"]);
      expect(usedLast.requests).toEqual(["/clear"]);
    });
  });

  test("clears bubbles once in every window that showed something", async () => {
    // Arrange
    const workspaceA = `${TEST_DIR}-ws-a`;
    const workspaceB = `${TEST_DIR}-ws-b`;
    const windowA = await openWindow(workspaceA);
    const windowB = await openWindow(workspaceB);
    await showExplanation(`${workspaceA}/a.ts`, 1, 2, "A");
    await showExplanation(`${workspaceB}/b.ts`, 1, 2, "B");

    // Act
    await clearExplanations();
    await clearExplanations();

    // Assert
    expect(windowA.requests).toEqual(["/explain", "/quiet", "/clear"]);
    expect(windowB.requests).toEqual(["/explain", "/clear", "/clear"]);
  });

  test("clears the windows still open after the last one shown in has closed", async () => {
    // Arrange
    const workspaceA = `${TEST_DIR}-ws-a`;
    const workspaceB = `${TEST_DIR}-ws-b`;
    await openWindow(workspaceA);
    const windowB = await openWindow(workspaceB);
    await openFile(`${workspaceA}/a.ts`, 1);
    await openFile(`${workspaceB}/b.ts`, 1);
    await windowB.close();

    // Act
    const cleared = await clearExplanations();
    const selection = await getSelection();

    // Assert
    expect(cleared).toEqual({ ok: true, window: workspaceA });
    expect(selection.window).toBe(workspaceA);
  });

  test("keeps clearing the tour's window, where the next step opens a new bubble", async () => {
    // Arrange
    const workspaceA = `${TEST_DIR}-ws-a`;
    const workspaceB = `${TEST_DIR}-ws-b`;
    const windowA = await openWindow(workspaceA);
    await openWindow(workspaceB);
    await startWalkthrough(
      tourOf(`${workspaceA}/one.ts`, `${workspaceA}/two.ts`),
    );
    await openFile(`${workspaceB}/b.ts`, 1);
    await clearExplanations();
    await navigateWalkthrough("next");

    // Act
    await clearExplanations();

    // Assert
    expect(windowA.requests).toEqual([
      "/walkthrough",
      "/clear",
      "/walkthrough/navigate",
      "/clear",
    ]);
  });

  test("clears a window before showing anything new there, even if another is slow", async () => {
    // Arrange
    const workspaceA = `${TEST_DIR}-ws-a`;
    const workspaceB = `${TEST_DIR}-ws-b`;
    const windowA = await openWindow(workspaceA);
    await openRawWindow(workspaceB, (socket) => {
      const reply = 'HTTP/1.1 200 OK\r\nContent-Length: 11\r\n\r\n{"ok":true}';
      setTimeout(() => socket.end(reply), 50);
    });
    await showExplanation(`${workspaceA}/a.ts`, 1, 2, "old");
    await openFile(`${workspaceB}/b.ts`, 1);

    // Act
    await Promise.all([
      clearExplanations(),
      showExplanation(`${workspaceA}/a.ts`, 1, 2, "new"),
    ]);

    // Assert
    expect(windowA.requests).toEqual(["/explain", "/clear", "/explain"]);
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
    expect(result.searched).toEqual(["/nowhere/project/src"]);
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
