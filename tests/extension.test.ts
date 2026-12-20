import { afterEach, describe, expect, jest, mock, spyOn, test } from "bun:test";
import { statSync } from "node:fs";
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
  onListening: () => {},
  onWindowStateChanged: () => {},
  focused: false,
  shown: [] as string[],
  bubbles: 0,
  voiceEnabled: false,
  showBubbles: true,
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
      createCommentThread: () => {
        editor.bubbles++;
        return { ...disposable };
      },
    }),
  },
  commands: { registerCommand: () => disposable, executeCommand() {} },
  window: {
    get state() {
      return { focused: editor.focused };
    },
    createOutputChannel: () => ({ ...disposable, info() {}, error() {} }),
    createStatusBarItem: () => ({ ...disposable, show() {}, hide() {} }),
    showInformationMessage: () => editor.onListening(),
    showErrorMessage() {},
    onDidChangeWindowState: (listener: () => void) => {
      editor.onWindowStateChanged = listener;
      return disposable;
    },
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
  getConfig: () => ({
    voiceEnabled: editor.voiceEnabled,
    showBubbles: editor.showBubbles,
    autoplay: false,
  }),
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
    const listening = new Promise<void>((resolve) => {
      editor.onListening = resolve;
    });
    activate(context);
    await listening;
  }

  function closeWindow() {
    for (const item of context.subscriptions.splice(0)) item.dispose();
  }

  afterEach(() => {
    jest.useRealTimers();
    closeWindow();
    mock.restore();
    editor.voiceEnabled = false;
    editor.showBubbles = true;
    editor.bubbles = 0;
    editor.focused = false;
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

  describe("counting as the window used last", () => {
    async function openAndWatch() {
      await openWindow([APP]);
      const [socketPath = ""] = socketCandidates([APP]);
      return { wasUsed: () => statSync(socketPath).mtimeMs > 0 };
    }

    function changeFocus(focused: boolean) {
      editor.focused = focused;
      editor.onWindowStateChanged();
    }

    test("happens when it gets the focus, not when it loses it", async () => {
      // Arrange
      const { wasUsed } = await openAndWatch();

      // Act
      changeFocus(false);
      const afterLosingFocus = wasUsed();
      changeFocus(true);

      // Assert
      expect([afterLosingFocus, wasUsed()]).toEqual([false, true]);
    });

    // Windows reopened in the background can claim the focus at first.
    for (const keepsFocus of [true, false]) {
      test(`${keepsFocus ? "happens" : "doesn't happen"} when it opens with the focus and ${keepsFocus ? "keeps" : "loses"} it`, async () => {
        // Arrange
        jest.useFakeTimers({ now: Date.now() });
        editor.focused = true;
        const { wasUsed } = await openAndWatch();

        // Act
        if (!keepsFocus) changeFocus(false);
        jest.advanceTimersByTime(1_000);

        // Assert
        expect(wasUsed()).toBe(keepsFocus);
      });
    }
  });

  test("shows and reads the code without a bubble when bubbles are off", async () => {
    // Arrange
    const voice = fakeVoice();
    editor.voiceEnabled = true;
    await openWindow([APP]);
    await explain("With a bubble.");
    const withBubbles = editor.bubbles;

    // Act
    editor.showBubbles = false;
    await explain("Without a bubble.");

    // Assert
    expect([withBubbles, editor.bubbles]).toEqual([1, 1]);
    expect(voice.heard).toEqual(["With a bubble.", "Without a bubble."]);
    expect(editor.shown.at(-1)).toBe(`${APP}/index.ts`);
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

  test("pauses its tour when told to be quiet", async () => {
    // Arrange
    const voice = fakeVoice();
    editor.voiceEnabled = true;
    await openWindow([APP]);
    const file = `${APP}/index.ts`;
    const steps = ["One.", "Two."].map((explanation) => ({
      file,
      line: 1,
      explanation,
    }));
    await send("/walkthrough", { steps });
    while (voice.heard.length === 0) await Bun.sleep(1);

    // Act
    await send("/quiet");
    voice.finish[0]?.();
    await Bun.sleep(20);

    // Assert
    expect(voice.heard).toEqual(["One."]);
    expect(await send("/walkthrough/status")).toMatchObject({
      active: true,
      paused: true,
      currentStep: 0,
    });
  });

  test("reads no further highlights of an explanation after being told to be quiet", async () => {
    // Arrange
    const voice = fakeVoice();
    editor.voiceEnabled = true;
    await openWindow([APP]);
    await explain("One.", "Two.");

    // Act
    await send("/quiet");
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
  async function startTour(
    config: object = { voiceEnabled: true, autoplay: false },
  ) {
    let openFile = () => {};
    const opening = new Promise<void>((resolve) => {
      openFile = resolve;
    });
    const bubbles = {
      text: "",
      show: (file: string) => (file === "slow.ts" ? opening : undefined),
      updateBubble(text: string) {
        bubbles.text = text;
      },
      clearSelection() {},
      clear() {
        bubbles.text = "cleared";
      },
      highlight() {},
    };
    const tour = createWalkthrough(
      { subscriptions: [] },
      bubbles,
      () => config,
      { info() {}, error() {} },
    );
    tour.start([
      { file: "slow.ts", line: 1, explanation: "First." },
      { file: "next.ts", line: 1, explanation: "Second." },
    ]);
    await Bun.sleep(0); // the first step starts opening
    return { tour, openFile, bubbles };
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

  describe("with an autoplay delay", () => {
    const config = { voiceEnabled: true, autoplay: true, autoplayDelay: 150 };

    // The first step has been read out, and the tour is waiting to move on.
    async function finishFirstStep(settings = config) {
      const voice = fakeVoice();
      const { tour, openFile, bubbles } = await startTour(settings);
      openFile();
      await Bun.sleep(0);
      voice.finish[0]?.();
      await Bun.sleep(20);
      return { voice, tour, bubbles };
    }

    test("waits after a step before moving on", async () => {
      // Act
      const { voice } = await finishFirstStep();
      const early = [...voice.heard];
      await Bun.sleep(300);

      // Assert
      expect(early).toEqual(["First."]);
      expect(voice.heard).toEqual(["First.", "Second."]);
    });

    // biome-ignore lint/suspicious/noExplicitAny: loaded by path, so untyped
    const controls: Record<string, (tour: any) => void> = {
      next: (tour) => tour.next(),
      prev: (tour) => tour.prev(),
      goto: (tour) => tour.goto(1),
      start: (tour) =>
        tour.start([{ file: "next.ts", line: 1, explanation: "Another." }]),
    };
    const heardAfter: Record<string, string> = {
      next: "Second.",
      prev: "First.",
      goto: "Second.",
      start: "Another.",
    };
    for (const [name, press] of Object.entries(controls)) {
      test(`doesn't keep ${name} waiting`, async () => {
        // Arrange
        const { voice, tour } = await finishFirstStep({
          ...config,
          autoplayDelay: 60_000,
        });

        // Act
        press(tour);
        await Bun.sleep(20);

        // Assert
        expect(voice.heard).toEqual(["First.", heardAfter[name] ?? ""]);
      });
    }

    test("doesn't keep pause or stop waiting", async () => {
      // Arrange
      const { tour, bubbles } = await finishFirstStep({
        ...config,
        autoplayDelay: 60_000,
      });

      // Act
      tour.pause();
      await Bun.sleep(20);
      const whenPaused = bubbles.text;
      tour.resume();
      await Bun.sleep(20);
      tour.stop();
      await Bun.sleep(20);

      // Assert
      expect(whenPaused).toContain("Resume");
      expect(bubbles.text).toBe("cleared");
    });

    test("only waits at the end of a step", async () => {
      // Arrange
      const voice = fakeVoice();
      const { tour, openFile } = await startTour({
        ...config,
        autoplayDelay: 60_000,
      });

      // Act
      tour.start([
        {
          file: "next.ts",
          line: 1,
          endLine: 9,
          explanation: "Intro.",
          highlights: [
            { line: 1, narration: "One." },
            { line: 2, narration: "Two." },
          ],
        },
      ]);
      openFile();
      for (let line = 0; line < 2; line++) {
        while (voice.finish.length <= line) await Bun.sleep(1);
        voice.finish[line]?.();
      }
      await Bun.sleep(20);

      // Assert
      expect(voice.heard).toEqual(["Intro.", "One.", "Two."]);
    });

    test("stays put when paused while waiting", async () => {
      // Arrange
      const { voice, tour } = await finishFirstStep();

      // Act
      tour.pause();
      await Bun.sleep(300);

      // Assert
      expect(voice.heard).toEqual(["First."]);
      expect(tour.status()).toMatchObject({ paused: true, currentStep: 0 });
    });
  });
});
