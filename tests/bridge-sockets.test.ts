import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, renameSync } from "node:fs";
import * as http from "node:http";
import { socketPathForDir } from "../src/socket";
import { createBridgeSockets } from "../vscode-extension/src/bridge-sockets";

const FOLDER_A = `/walkthrough-test-${process.pid}/a`;
const FOLDER_B = `/walkthrough-test-${process.pid}/b`;

const windows: { close(): void }[] = [];

function makeSUT(name = "this window") {
  const sut = createBridgeSockets((_req, res) => res.end(name));
  windows.push(sut);
  return { sut };
}

// Looks for the socket where the MCP server does, so these tests also fail if
// the two sides stop agreeing on its path.
function whoAnswersFor(folder: string): Promise<string> {
  return new Promise((resolve) => {
    const req = http.request(
      { socketPath: socketPathForDir(folder), agent: false },
      (res) => {
        let name = "";
        res.on("data", (chunk) => {
          name += chunk;
        });
        res.on("end", () => resolve(name));
      },
    );
    req.on("error", () => resolve("nobody"));
    req.end();
  });
}

// Closing a server removes the path it listened on, so moving the file first
// leaves what a crashed window does: a socket that nothing listens on.
async function leaveSocketBehind(folder: string) {
  const path = socketPathForDir(folder);
  const server = http.createServer();
  await new Promise<void>((done) => server.listen(`${path}.moved`, done));
  renameSync(`${path}.moved`, path);
  await new Promise((done) => server.close(done));
}

afterEach(() => {
  for (const window of windows.splice(0)) window.close();
});

describe("BridgeSockets", () => {
  test("answers for every workspace folder, not just the first", async () => {
    // Arrange
    const { sut } = makeSUT();

    // Act
    const result = await sut.listenFor([FOLDER_A, FOLDER_B]);

    // Assert
    expect(await whoAnswersFor(FOLDER_A)).toBe("this window");
    expect(await whoAnswersFor(FOLDER_B)).toBe("this window");
    expect(result).toEqual({
      opened: [socketPathForDir(FOLDER_A), socketPathForDir(FOLDER_B)],
      errors: [],
    });
  });

  test("leaves no sockets behind when closed", async () => {
    // Arrange
    const { sut } = makeSUT();
    await sut.listenFor([FOLDER_A, FOLDER_B]);

    // Act
    sut.close();

    // Assert
    expect(existsSync(socketPathForDir(FOLDER_A))).toBe(false);
    expect(existsSync(socketPathForDir(FOLDER_B))).toBe(false);
  });

  describe("when the workspace folders change", () => {
    test("starts answering for an added folder and keeps the others", async () => {
      // Arrange
      const { sut } = makeSUT();
      await sut.listenFor([FOLDER_A]);

      // Act
      const result = await sut.listenFor([FOLDER_A, FOLDER_B]);

      // Assert
      expect(await whoAnswersFor(FOLDER_A)).toBe("this window");
      expect(await whoAnswersFor(FOLDER_B)).toBe("this window");
      expect(result).toEqual({
        opened: [socketPathForDir(FOLDER_B)],
        errors: [],
      });
    });

    test("stops answering for a removed folder", async () => {
      // Arrange
      const { sut } = makeSUT();
      await sut.listenFor([FOLDER_A, FOLDER_B]);

      // Act
      await sut.listenFor([FOLDER_A]);

      // Assert
      expect(await whoAnswersFor(FOLDER_A)).toBe("this window");
      expect(await whoAnswersFor(FOLDER_B)).toBe("nobody");
    });
  });

  describe("when a folder's socket file already exists", () => {
    test("replaces one that a crashed window left behind", async () => {
      // Arrange
      const { sut } = makeSUT();
      await leaveSocketBehind(FOLDER_A);

      // Act
      const { errors } = await sut.listenFor([FOLDER_A]);

      // Assert
      expect(errors).toEqual([]);
      expect(await whoAnswersFor(FOLDER_A)).toBe("this window");
    });

    test("leaves one that another window answers on, even after closing", async () => {
      // Arrange
      const { sut: other } = makeSUT("other window");
      await other.listenFor([FOLDER_A]);
      const { sut } = makeSUT();

      // Act
      const { errors } = await sut.listenFor([FOLDER_A]);
      sut.close();

      // Assert
      expect(errors).toHaveLength(1);
      expect(await whoAnswersFor(FOLDER_A)).toBe("other window");
    });

    test("still answers for the folders no other window has", async () => {
      // Arrange
      const { sut: other } = makeSUT("other window");
      await other.listenFor([FOLDER_A]);
      const { sut } = makeSUT();

      // Act
      await sut.listenFor([FOLDER_A, FOLDER_B]);

      // Assert
      expect(await whoAnswersFor(FOLDER_B)).toBe("this window");
    });
  });
});
