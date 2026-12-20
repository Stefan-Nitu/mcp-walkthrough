import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import * as http from "node:http";
import { join } from "node:path";
import { socketCandidates } from "../src/socket";
import * as tts from "../vscode-extension/src/tts";

const EXTENSION = join(import.meta.dir, "../vscode-extension/src");
const APP = `/walkthrough-test-${process.pid}/app`;
const DOCS = `/walkthrough-test-${process.pid}/docs`;

const disposable = { dispose() {} };
const editor = {
  folders: [] as string[],
  onFoldersChanged: () => {},
  shown: [] as string[],
  voiceEnabled: false,
};

// Stands in for the parts of the VS Code API that the extension uses.
class Range {
  start: object;
  end: object;
  constructor(line: number, character: number, endLine: number, end: number) {
    this.start = { line, character };
    this.end = { line: endLine, character: end };
  }
}
mock.module("vscode", () => ({
  Range,
  Selection: class {},
  MarkdownString: class {},
  CommentMode: {},
  CommentThreadCollapsibleState: {},
  TextEditorRevealType: {},
  StatusBarAlignment: {},
  Uri: { file: (fsPath: string) => ({ fsPath }) },
  comments: {
    createCommentController: () => ({
      ...disposable,
      createCommentThread: () => ({ ...disposable }),
    }),
  },
  commands: { registerCommand: () => disposable, executeCommand() {} },
  window: {
    createOutputChannel: () => ({ ...disposable, info() {}, error() {} }),
    createStatusBarItem: () => ({ ...disposable, show() {}, hide() {} }),
    showInformationMessage() {},
    showErrorMessage() {},
    showTextDocument: async ({ uri }: { uri: { fsPath: string } }) => {
      editor.shown.push(uri.fsPath);
      return { revealRange() {} };
    },
  },
  workspace: {
    get workspaceFolders() {
      return editor.folders.map((fsPath) => ({ uri: { fsPath } }));
    },
    onDidChangeWorkspaceFolders: (listener: () => void) => {
      editor.onFoldersChanged = listener;
      return disposable;
    },
    openTextDocument: async (uri: object) => ({
      uri,
      lineAt: () => ({ text: "" }),
    }),
  },
}));
// The developer's own settings would apply otherwise, voice included.
mock.module(join(EXTENSION, "config.ts"), () => ({
  getConfig: () => ({ voiceEnabled: editor.voiceEnabled, autoplay: false }),
  updateConfig() {},
}));
// By path, because the types for "vscode" aren't installed in every checkout.
const { activate } = await import(join(EXTENSION, "extension.ts"));
const { createWalkthrough } = await import(join(EXTENSION, "walkthrough.ts"));

// Records what is read out. A line lasts until its finish function is called.
function fakeVoice() {
  const heard: string[] = [];
  const finish: (() => void)[] = [];
  spyOn(tts, "speak").mockImplementation((text) => {
    heard.push(text);
    return new Promise((resolve) => finish.push(resolve));
  });
  return { heard, finish };
}

describe("extension", () => {
  const context = { subscriptions: [] as { dispose(): void }[] };

  async function openWindow(folders: string[]) {
    editor.folders = folders;
    editor.shown = [];
    activate(context);
    const isFound = (folder: string) => socketCandidates([folder]).length > 0;
    while (!folders.every(isFound)) await Bun.sleep(1);
  }

  function closeWindow() {
    for (const item of context.subscriptions.splice(0)) item.dispose();
  }

  afterEach(() => {
    closeWindow();
    mock.restore();
    editor.voiceEnabled = false;
  });

  // Finds the window from a folder, as the MCP server does.
  function send(
    endpoint: string,
    data: object = {},
    from = APP,
  ): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          socketPath: socketCandidates([from])[0],
          path: endpoint,
          method: "POST",
          agent: false,
        },
        async (res) => {
          let body = "";
          for await (const chunk of res) body += chunk;
          resolve(JSON.parse(body));
        },
      );
      req.on("error", reject);
      req.end(JSON.stringify(data));
    });
  }

  function explain(...narrations: string[]) {
    return send("/explain", {
      file: `${APP}/index.ts`,
      line: 1,
      endLine: 9,
      explanation: "Intro.",
      highlights: narrations.map((narration) => ({ line: 1, narration })),
    });
  }

  test("shows a file from any workspace folder", async () => {
    // Arrange
    await openWindow([APP, DOCS]);
    const file = `${DOCS}/guide.ts`;

    // Act
    const result = await send("/open", { file, line: 1 });

    // Assert
    expect(result).toEqual({ ok: true });
    expect(editor.shown).toEqual([file]);
  });

  test("is found from a folder added while it is open", async () => {
    // Arrange
    await openWindow([APP]);

    // Act
    editor.folders = [APP, DOCS];
    editor.onFoldersChanged();

    // Assert
    expect(socketCandidates([DOCS])).toEqual(socketCandidates([APP]));
  });

  test("is no longer found once it closes", async () => {
    // Arrange
    await openWindow([APP, DOCS]);

    // Act
    closeWindow();
    await Bun.sleep(20);

    // Assert
    expect(socketCandidates([APP, DOCS])).toEqual([]);
  });

  test("is not found when it closes while still starting", async () => {
    // Arrange
    editor.folders = [APP, DOCS];
    activate(context);

    // Act
    closeWindow();
    await Bun.sleep(20);

    // Assert
    expect(socketCandidates([APP, DOCS])).toEqual([]);
  });

  test("reads no further highlights of an explanation after a stop", async () => {
    // Arrange
    const voice = fakeVoice();
    editor.voiceEnabled = true;
    await openWindow([APP]);
    await explain("One.", "Two.");

    // Act
    await send("/walkthrough/navigate", { action: "stop" });
    voice.finish[0]?.();
    await Bun.sleep(20);

    // Assert
    expect(voice.heard).toEqual(["One."]);
  });

  test("reads only the newest explanation", async () => {
    // Arrange
    const voice = fakeVoice();
    editor.voiceEnabled = true;
    await openWindow([APP]);
    await explain("One.", "Two.");

    // Act
    await explain("Three.");
    voice.finish[0]?.();
    await Bun.sleep(20);

    // Assert
    expect(voice.heard).toEqual(["One.", "Three."]);
  });

  test("refuses a tour with a file outside the workspace", async () => {
    // Arrange
    await openWindow([APP]);
    const steps = [
      { file: `${APP}/index.ts`, line: 1, explanation: "Inside." },
      { file: "/elsewhere/other.ts", line: 1, explanation: "Outside." },
    ];

    // Act
    const result = await send("/walkthrough", { steps });

    // Assert
    expect(result.error).toContain("/elsewhere/other.ts");
    expect(await send("/walkthrough/status")).toMatchObject({ active: false });
  });
});

describe("tour playback", () => {
  afterEach(() => {
    mock.restore();
  });

  // Starts a two-step tour whose first file doesn't open until openFile().
  async function startTour() {
    let openFile = () => {};
    const opening = new Promise<void>((resolve) => {
      openFile = resolve;
    });
    const bubbles = {
      show: (file: string) => (file === "slow.ts" ? opening : undefined),
      updateBubble() {},
      clearSelection() {},
    };
    const tour = createWalkthrough(
      { subscriptions: [] },
      bubbles,
      () => ({ voiceEnabled: true, autoplay: false }),
      { info() {}, error() {} },
    );
    tour.start([
      { file: "slow.ts", line: 1, explanation: "First." },
      { file: "next.ts", line: 1, explanation: "Second." },
    ]);
    await Bun.sleep(0); // the first step starts opening
    return { tour, openFile };
  }

  test("doesn't read out a step that was left while its file was opening", async () => {
    // Arrange
    const voice = fakeVoice();
    const { tour, openFile } = await startTour();

    // Act
    tour.goto(1);
    openFile();
    await Bun.sleep(20);

    // Assert
    expect(voice.heard).toEqual(["Second."]);
  });

  test("still reads the step when told to resume a tour that isn't paused", async () => {
    // Arrange
    const voice = fakeVoice();
    const { tour, openFile } = await startTour();

    // Act
    tour.resume();
    openFile();
    await Bun.sleep(20);

    // Assert
    expect(voice.heard).toEqual(["First."]);
  });

  test("still reads the step when another tour is refused", async () => {
    // Arrange
    const voice = fakeVoice();
    const { tour, openFile } = await startTour();
    const outOfRange = {
      file: "other.ts",
      line: 1,
      highlights: [{ line: 5, narration: "Elsewhere." }],
    };

    // Act
    expect(() => tour.start([outOfRange])).toThrow();
    openFile();
    await Bun.sleep(20);

    // Assert
    expect(voice.heard).toEqual(["First."]);
  });
});
