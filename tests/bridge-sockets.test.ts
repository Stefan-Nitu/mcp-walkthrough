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

async function openWindow(name: string, folders: string[]) {
  const window = await openBridgeSocket(folders[0] ?? "", (_req, res) =>
    res.end(name),
  );
  windows.push(window);
  window.linkFolders(folders);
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
  const socket = basename(window.path);
  const linkEnd = socket.replace("walkthrough-bridge-", "-in-");
  return readdirSync("/tmp")
    .filter((name) => name === socket || name.endsWith(linkEnd))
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

  describe("when two windows have the same folder open", () => {
    const layouts = {
      "as the first folder of both": [[FOLDER_B], [FOLDER_B, FOLDER_A]],
      "as the first folder of one": [[FOLDER_B], [FOLDER_A, FOLDER_B]],
    };
    for (const [layout, [one = [], two = []]] of Object.entries(layouts)) {
      test(`the one used last answers (${layout})`, async () => {
        // Arrange
        const first = await openWindow("one", one);
        const second = await openWindow("two", two);

        // Act
        second.markUsed();
        const afterUsingTwo = await whoAnswersFor(FOLDER_B);
        await Bun.sleep(2); // a later moment, as file times have limits
        first.markUsed();
        const afterUsingOne = await whoAnswersFor(FOLDER_B);

        // Assert
        expect([afterUsingTwo, afterUsingOne]).toEqual(["two", "one"]);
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

      test(`whichever is left answers (${layout})`, async () => {
        // Arrange
        const first = await openWindow("one", one);
        const second = await openWindow("two", two);

        // Act
        second.close();
        const afterClosingTwo = await whoAnswersFor(FOLDER_B);
        await openWindow("two again", two);
        first.close();
        const afterClosingOne = await whoAnswersFor(FOLDER_B);

        // Assert
        expect(afterClosingTwo).toBe("one");
        expect(afterClosingOne).toBe("two again");
      });
    }

    test("the names they need are used again after a crash", async () => {
      // Arrange
      await openWindow("one", [FOLDER_A]);
      const crashed = await openWindow("two", [FOLDER_A, FOLDER_B]);
      crash(crashed);

      // Act
      const reopened = await openWindow("two again", [FOLDER_A, FOLDER_B]);

      // Assert
      expect(reopened.path).toBe(crashed.path);
      expect(await whoAnswersFor(FOLDER_B)).toBe("two again");
    });

    test("a window is still found from a folder that only it has", async () => {
      // Act
      await openWindow("only a", [FOLDER_A]);
      await openWindow("a and b", [FOLDER_A, FOLDER_B]);

      // Assert
      expect(await whoAnswersFor(FOLDER_B)).toBe("a and b");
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

    for (const start of ["fresh", "after a crash"]) {
      test(`lets two windows starting together both be reached (${start})`, async () => {
        // Arrange
        if (start === "after a crash") {
          crash(await openWindow("crashed", [FOLDER_A]));
        }

        // Act
        const opened = await Promise.all([
          openWindow("one", [FOLDER_A]),
          openWindow("two", [FOLDER_A]),
        ]);

        // Assert
        const answers = await Promise.all(opened.map(({ path }) => ask(path)));
        expect(answers).toEqual(["one", "two"]);
      });
    }
  });
});
