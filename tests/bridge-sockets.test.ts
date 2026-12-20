import { afterEach, describe, expect, test } from "bun:test";
import { readdirSync, renameSync } from "node:fs";
import * as http from "node:http";
import { basename, join } from "node:path";
import { allBridgeSockets, socketCandidates } from "../src/socket";
import {
  type BridgeSocket,
  openBridgeSocket,
} from "../vscode-extension/src/bridge-sockets";

const FOLDER_A = `/walkthrough-test-${process.pid}/a`;
const FOLDER_B = `/walkthrough-test-${process.pid}/b`;

const windows: BridgeSocket[] = [];

async function openWindow(name: string, [first = "", ...others]: string[]) {
  const window = await openBridgeSocket(first, (_req, res) => res.end(name));
  windows.push(window);
  window.linkFolders(others);
  return window;
}

// Looks for a window the way the MCP server does, so these tests also fail if
// the two sides stop agreeing on where to look.
async function whoAnswersFor(folder: string): Promise<string> {
  for (const socketPath of socketCandidates([folder])) {
    const name = await ask(socketPath);
    if (name) return name;
  }
  return "nobody";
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
  const id = basename(window.path, ".sock").split("-").at(-1) ?? "";
  return readdirSync("/tmp")
    .filter((name) => name.includes(id))
    .map((name) => join("/tmp", name));
}

// Closing cleans up, so the files are moved out of its way and back. What is
// left is what a crash leaves: files that nothing listens on.
function crash(window: BridgeSocket) {
  const files = filesOf(window);
  for (const file of files) renameSync(file, `${file}.moved`);
  window.close();
  for (const file of files) renameSync(`${file}.moved`, file);
}

afterEach(() => {
  for (const window of windows.splice(0)) window.close();
});

describe("BridgeSocket", () => {
  test("answers for every workspace folder, not just the first", async () => {
    // Act
    await openWindow("window", [FOLDER_A, FOLDER_B]);

    // Assert
    expect(await whoAnswersFor(FOLDER_A)).toBe("window");
    expect(await whoAnswersFor(FOLDER_B)).toBe("window");
  });

  test("counts as one window however many folders it has", async () => {
    // Act
    const window = await openWindow("window", [FOLDER_A, FOLDER_B]);

    // Assert
    const files = filesOf(window);
    const counted = allBridgeSockets().filter((path) => files.includes(path));
    expect(counted).toEqual([window.path]);
  });

  test("leaves no files behind when closed", async () => {
    // Arrange
    const window = await openWindow("window", [FOLDER_A, FOLDER_B]);

    // Act
    window.close();

    // Assert
    expect(filesOf(window)).toEqual([]);
  });

  describe("when the workspace folders change", () => {
    test("answers for an added folder", async () => {
      // Arrange
      const window = await openWindow("window", [FOLDER_A]);

      // Act
      window.linkFolders([FOLDER_B]);

      // Assert
      expect(await whoAnswersFor(FOLDER_A)).toBe("window");
      expect(await whoAnswersFor(FOLDER_B)).toBe("window");
    });

    test("stops answering for a removed folder", async () => {
      // Arrange
      const window = await openWindow("window", [FOLDER_A, FOLDER_B]);

      // Act
      window.linkFolders([]);

      // Assert
      expect(await whoAnswersFor(FOLDER_A)).toBe("window");
      expect(await whoAnswersFor(FOLDER_B)).toBe("nobody");
    });
  });

  describe("when two windows have the same folder open", () => {
    test("the one that has it first answers, if it opened last", async () => {
      // Act
      await openWindow("a and b", [FOLDER_A, FOLDER_B]);
      await openWindow("only b", [FOLDER_B]);

      // Assert
      expect(await whoAnswersFor(FOLDER_A)).toBe("a and b");
      expect(await whoAnswersFor(FOLDER_B)).toBe("only b");
    });

    test("the one that has it first answers, if it opened first", async () => {
      // Act
      await openWindow("only b", [FOLDER_B]);
      await openWindow("a and b", [FOLDER_A, FOLDER_B]);

      // Assert
      expect(await whoAnswersFor(FOLDER_A)).toBe("a and b");
      expect(await whoAnswersFor(FOLDER_B)).toBe("only b");
    });

    test("whichever is left answers once the other closes", async () => {
      // Arrange
      const both = await openWindow("a and b", [FOLDER_A, FOLDER_B]);
      const onlyB = await openWindow("only b", [FOLDER_B]);

      // Act
      onlyB.close();
      const afterOnlyB = await whoAnswersFor(FOLDER_B);
      await openWindow("only b again", [FOLDER_B]);
      both.close();

      // Assert
      expect(afterOnlyB).toBe("a and b");
      expect(await whoAnswersFor(FOLDER_B)).toBe("only b again");
    });
  });

  describe("when its first folder's socket already exists", () => {
    test("replaces one that a crashed window left behind", async () => {
      // Arrange
      crash(await openWindow("crashed", [FOLDER_A, FOLDER_B]));

      // Act
      await openWindow("reopened", [FOLDER_A, FOLDER_B]);

      // Assert
      expect(await whoAnswersFor(FOLDER_A)).toBe("reopened");
      expect(await whoAnswersFor(FOLDER_B)).toBe("reopened");
    });

    test("forgets a crashed window's folders that are no longer open", async () => {
      // Arrange
      crash(await openWindow("crashed", [FOLDER_A, FOLDER_B]));

      // Act
      await openWindow("reopened", [FOLDER_A]);

      // Assert
      expect(await whoAnswersFor(FOLDER_B)).toBe("nobody");
    });

    test("leaves it to the window that answers on it", async () => {
      // Arrange
      await openWindow("first", [FOLDER_A]);

      // Act
      const second = openWindow("second", [FOLDER_A]);

      // Assert
      await expect(second).rejects.toThrow(
        `another window is already listening for ${FOLDER_A}`,
      );
      expect(await whoAnswersFor(FOLDER_A)).toBe("first");
    });

    for (const start of ["fresh", "after a crash"]) {
      test(`lets only one of two windows starting together have it (${start})`, async () => {
        // Arrange
        if (start === "after a crash") {
          crash(await openWindow("crashed", [FOLDER_A]));
        }

        // Act
        const [one, two] = await Promise.allSettled([
          openWindow("one", [FOLDER_A]),
          openWindow("two", [FOLDER_A]),
        ]);

        // Assert
        expect([one.status, two.status].sort()).toEqual([
          "fulfilled",
          "rejected",
        ]);
        expect(await whoAnswersFor(FOLDER_A)).toBe(
          one.status === "fulfilled" ? "one" : "two",
        );
      });
    }
  });
});
