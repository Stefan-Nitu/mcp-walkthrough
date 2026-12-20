import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import {
  existsSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import * as http from "node:http";
import { basename, join } from "node:path";
import {
  allBridgeSockets,
  socketCandidates,
  socketPathForDir,
} from "../src/socket";
import {
  type BridgeSocket,
  openBridgeSocket,
} from "../vscode-extension/src/bridge-sockets";

const FOLDER_A = `/walkthrough-test-${process.pid}/a`;
const FOLDER_B = `/walkthrough-test-${process.pid}/b`;

const windows: { close(): void }[] = [];

async function openWindow(name: string, folders: string[]) {
  const window = await openBridgeSocket((_req, res) => res.end(name));
  windows.push(window);
  window.linkFolders(folders);
  return window;
}

// Up to 0.4.0, a window listened on its first folder's plain name, and deleted
// whatever had that name when it closed, even if it had failed to listen.
async function openOldWindow(name: string, folder: string) {
  const path = socketPathForDir(folder);
  const server = http.createServer((_req, res) => res.end(name));
  await new Promise<void>((resolve) => {
    server.on("error", () => resolve());
    server.listen(path, resolve);
  });
  const window = {
    close() {
      server.close();
      rmSync(path, { force: true });
    },
  };
  windows.push(window);
  return window;
}

// Looks for a window the way the MCP server does, so these tests also fail if
// the two sides stop agreeing on where to look.
async function whoAnswersFor(folder: string): Promise<string> {
  const [first = "nobody"] = await allWhoAnswerFor(folder);
  return first;
}

async function allWhoAnswerFor(folder: string): Promise<string[]> {
  const names = await Promise.all(socketCandidates([folder]).map(ask));
  return names.filter((name) => name !== null);
}

function ask(socketPath: string): Promise<string | null> {
  return new Promise((resolve) => {
    const req = http.request({ socketPath, agent: false }, (res) => {
      let name = "";
      res.on("data", (chunk) => {
        name += chunk;
      });
      res.on("end", () => resolve(name));
    });
    req.on("error", () => resolve(null));
    req.end();
  });
}

function filesOf(window: BridgeSocket): string[] {
  const id = basename(window.path, ".sock").replace("walkthrough-bridge-", "");
  return readdirSync("/tmp")
    .filter((name) => name.includes(id))
    .map((name) => join("/tmp", name));
}

// Closing cleans up, so the files are moved out of its way and back. What is
// left is what a crash leaves: files that nothing listens on.
function crash(window: BridgeSocket): string[] {
  const files = filesOf(window);
  for (const file of files) renameSync(file, `${file}.moved`);
  window.close();
  for (const file of files) renameSync(`${file}.moved`, file);
  leftovers.push(...files);
  return files;
}

const leftovers: string[] = [];

afterEach(() => {
  setSystemTime();
  for (const window of windows.splice(0)) window.close();
  for (const file of leftovers.splice(0)) rmSync(file, { force: true });
});

describe("BridgeSocket", () => {
  test("answers for every workspace folder, not just the first", async () => {
    // Act
    await openWindow("window", [FOLDER_A, FOLDER_B]);

    // Assert
    expect(await whoAnswersFor(FOLDER_A)).toBe("window");
    expect(await whoAnswersFor(FOLDER_B)).toBe("window");
  });

  test("is one window however many folders it has", async () => {
    // Act
    const window = await openWindow("window", [FOLDER_A, FOLDER_B]);

    // Assert
    expect(socketCandidates([FOLDER_A, FOLDER_B])).toEqual([window.path]);
    expect(allBridgeSockets()).toContain(window.path);
    const links = filesOf(window).filter((file) => file !== window.path);
    for (const link of [...links, socketPathForDir(FOLDER_A)]) {
      expect(allBridgeSockets()).not.toContain(link);
    }
  });

  test("leaves no files behind when closed", async () => {
    // Arrange
    const window = await openWindow("window", [FOLDER_A, FOLDER_B]);

    // Act
    window.close();

    // Assert
    expect(filesOf(window)).toEqual([]);
    expect(existsSync(socketPathForDir(FOLDER_A))).toBe(false);
  });

  describe("when the workspace folders change", () => {
    test("answers for an added folder", async () => {
      // Arrange
      const window = await openWindow("window", [FOLDER_A]);

      // Act
      window.linkFolders([FOLDER_A, FOLDER_B]);

      // Assert
      expect(await whoAnswersFor(FOLDER_A)).toBe("window");
      expect(await whoAnswersFor(FOLDER_B)).toBe("window");
    });

    test("stops answering for a removed folder", async () => {
      // Arrange
      const window = await openWindow("window", [FOLDER_A, FOLDER_B]);

      // Act
      window.linkFolders([FOLDER_A]);

      // Assert
      expect(await whoAnswersFor(FOLDER_A)).toBe("window");
      expect(await whoAnswersFor(FOLDER_B)).toBe("nobody");
    });
  });

  describe("when several windows have the same folder open", () => {
    const layouts = {
      "as the first folder of both": [[FOLDER_B], [FOLDER_B, FOLDER_A]],
      "as the first folder of one": [[FOLDER_B], [FOLDER_A, FOLDER_B]],
    };
    for (const [layout, [one = [], two = []]] of Object.entries(layouts)) {
      test(`the one used last comes first (${layout})`, async () => {
        // Arrange
        const first = await openWindow("one", one);
        const second = await openWindow("two", two);

        // Act
        second.markUsed();
        const afterUsingTwo = await allWhoAnswerFor(FOLDER_B);
        await Bun.sleep(2); // a later moment, as file times have limits
        first.markUsed();
        const afterUsingOne = await allWhoAnswerFor(FOLDER_B);

        // Assert
        expect(afterUsingTwo).toEqual(["two", "one"]);
        expect(afterUsingOne).toEqual(["one", "two"]);
      });

      test(`one that was only opened doesn't count as used (${layout})`, async () => {
        // Arrange
        const first = await openWindow("one", one);
        first.markUsed();
        await Bun.sleep(2);

        // Act
        await openWindow("two", two);

        // Assert
        expect(await whoAnswersFor(FOLDER_B)).toBe("one");
      });

      test(`closing one leaves the other (${layout})`, async () => {
        // Arrange
        const first = await openWindow("one", one);
        const second = await openWindow("two", two);

        // Act
        second.close();
        const afterClosingTwo = await allWhoAnswerFor(FOLDER_B);
        await openWindow("two again", two);
        first.close();
        const afterClosingOne = await allWhoAnswerFor(FOLDER_B);

        // Assert
        expect(afterClosingTwo).toEqual(["one"]);
        expect(afterClosingOne).toEqual(["two again"]);
      });
    }

    test("all can be reached when they start together", async () => {
      // Act
      await Promise.all([
        openWindow("one", [FOLDER_A]),
        openWindow("two", [FOLDER_A]),
        openWindow("three", [FOLDER_A]),
      ]);

      // Assert
      const answers = await allWhoAnswerFor(FOLDER_A);
      expect(answers.sort()).toEqual(["one", "three", "two"]);
    });
  });

  test("can be found again after /tmp has been cleaned, once it is used", async () => {
    // Arrange
    const window = await openWindow("window", [FOLDER_A, FOLDER_B]);
    const links = filesOf(window).filter((file) => file !== window.path);
    for (const link of [...links, socketPathForDir(FOLDER_A)]) rmSync(link);

    // Act
    window.markUsed();

    // Assert
    expect(await whoAnswersFor(FOLDER_A)).toBe("window");
    expect(await whoAnswersFor(FOLDER_B)).toBe("window");
    expect(await ask(socketPathForDir(FOLDER_A))).toBe("window");
  });

  describe("after a crash", () => {
    test("a reopened window answers", async () => {
      // Arrange
      crash(await openWindow("crashed", [FOLDER_A, FOLDER_B]));

      // Act
      await openWindow("reopened", [FOLDER_A, FOLDER_B]);

      // Assert
      expect(await allWhoAnswerFor(FOLDER_A)).toEqual(["reopened"]);
      expect(await allWhoAnswerFor(FOLDER_B)).toEqual(["reopened"]);
    });

    test("the next window to open clears away what was left", async () => {
      // Arrange
      const left = crash(await openWindow("crashed", [FOLDER_A, FOLDER_B]));
      const running = await openWindow("running", [FOLDER_A]);
      setSystemTime(Date.now() + 60_000);

      // Act
      await openWindow("next", [FOLDER_B]);

      // Assert
      expect(left.filter((file) => existsSync(file))).toEqual([]);
      expect(filesOf(running)).toHaveLength(2);
    });

    test("something this new is left alone, as its window may still be opening", async () => {
      // Arrange
      const opening = `/tmp/walkthrough-bridge-opening-${process.pid}.sock`;
      writeFileSync(opening, "");
      leftovers.push(opening);

      // Act
      await openWindow("next", [FOLDER_A]);

      // Assert
      expect(existsSync(opening)).toBe(true);
    });
  });

  describe("alongside version 0.4.0", () => {
    test("an old server finds it by its first folder", async () => {
      // Act
      await openWindow("new", [FOLDER_A, FOLDER_B]);

      // Assert
      expect(await ask(socketPathForDir(FOLDER_A))).toBe("new");
    });

    test("stays reachable however often an old window opens and closes", async () => {
      // Arrange
      await openWindow("new", [FOLDER_A]);

      // Act
      const old = await openOldWindow("old", FOLDER_A);
      old.close();
      const oldAgain = await openOldWindow("old again", FOLDER_A);
      const together = await allWhoAnswerFor(FOLDER_A);
      oldAgain.close();

      // Assert
      expect(together.sort()).toEqual(["new", "old again"]);
      expect(await allWhoAnswerFor(FOLDER_A)).toEqual(["new"]);
    });

    test("doesn't cut off an old window when it closes", async () => {
      // Arrange
      const window = await openWindow("new", [FOLDER_A]);
      const old = await openOldWindow("old", FOLDER_A);
      old.close(); // takes the new window's link with it
      await openOldWindow("old again", FOLDER_A);

      // Act
      window.close();

      // Assert
      expect(await allWhoAnswerFor(FOLDER_A)).toEqual(["old again"]);
    });
  });
});
