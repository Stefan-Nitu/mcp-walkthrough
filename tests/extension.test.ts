import { afterEach, describe, expect, jest, mock, spyOn, test } from "bun:test";
import { statSync } from "node:fs";
import * as http from "node:http";
import { basename, join } from "node:path";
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
  opening: new Map<string, Promise<void>>(), // files that take a while to open
  shown: [] as string[],
  focusMoves: [] as string[], // what took the keyboard away from the user
  bubbles: new Set<Bubble>(), // on screen
  voiceEnabled: false,
  showBubbles: true,
  autoplay: false,
};

interface Bubble {
  uri: { fsPath: string };
  range: { start: { line: number } };
  comments: { body: { value: string } }[];
}

// As "file:line text", without the controls under a tour's bubble.
function bubblesOnScreen(): string[] {
  return [...editor.bubbles].map(({ uri, range, comments }) => {
    const [text] = (comments[0]?.body.value ?? "").split("\n\n---\n");
    return `${basename(uri.fsPath)}:${range.start.line + 1} ${text}`;
  });
}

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
  MarkdownString: class {
    value: string;
    constructor(value: string) {
      this.value = value;
    }
  },
  CommentMode: {},
  CommentThreadCollapsibleState: {},
  TextEditorRevealType: {},
  StatusBarAlignment: {},
  Uri: { file: (fsPath: string) => ({ fsPath }) },
  comments: {
    createCommentController: () => ({
      ...disposable,
      createCommentThread: (
        uri: Bubble["uri"],
        range: Bubble["range"],
        comments: Bubble["comments"],
      ) => {
        const bubble = {
          uri,
          range,
          comments,
          dispose: () => editor.bubbles.delete(bubble),
        };
        editor.bubbles.add(bubble);
        return bubble;
      },
    }),
  },
  commands: {
    registerCommand: () => disposable,
    executeCommand: (command: string) => {
      if (command !== "setContext") editor.focusMoves.push(command);
    },
  },
  window: {
    activeTerminal: {
      show: (preserveFocus?: boolean) => {
        if (!preserveFocus) editor.focusMoves.push("terminal");
      },
    },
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
    showTextDocument: async (
      { uri }: { uri: { fsPath: string } },
      { preserveFocus }: { preserveFocus?: boolean },
    ) => {
      editor.shown.push(uri.fsPath);
      if (!preserveFocus) editor.focusMoves.push("editor");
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
    openTextDocument: async (uri: { fsPath: string }) => {
      await editor.opening.get(uri.fsPath);
      return { uri, lineAt: () => ({ text: "" }) };
    },
  },
}));
// The developer's own settings would apply otherwise, voice included.
mock.module(join(EXTENSION, "config.ts"), () => ({
  getConfig: () => ({
    voiceEnabled: editor.voiceEnabled,
    showBubbles: editor.showBubbles,
    autoplay: editor.autoplay,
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
  const hears = async (lines: number) => {
    while (heard.length < lines) await Bun.sleep(1);
  };
  return { heard, finish, hears };
}

describe("extension", () => {
  const context = { subscriptions: [] as { dispose(): void }[] };

  async function openWindow(folders: string[]) {
    editor.folders = folders;
    editor.shown = [];
    editor.focusMoves = [];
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
    editor.bubbles.clear();
    editor.focused = false;
    editor.autoplay = false;
    editor.opening.clear();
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

  // Otherwise what the user is typing acts on the file that was just shown. In
  // the Explorer, clearing a line with Cmd+Backspace deletes it.
  test("leaves the keyboard where the user is typing", async () => {
    // Arrange
    await openWindow([APP]);

    // Act
    await send("/open", { file: `${APP}/index.ts`, line: 1 });
    await Bun.sleep(200); // focus must not move a moment later either

    // Assert
    expect(editor.shown).toEqual([`${APP}/index.ts`]);
    expect(editor.focusMoves).toEqual([]);
  });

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

  test("ends up at the newest file when an older one opens more slowly", async () => {
    // Arrange
    await openWindow([APP]);
    let openOlder = () => {};
    editor.opening.set(
      `${APP}/older.ts`,
      new Promise((resolve) => {
        openOlder = resolve;
      }),
    );
    const older = send("/open", { file: `${APP}/older.ts`, line: 1 });
    await Bun.sleep(5);

    // Act
    await send("/open", { file: `${APP}/newer.ts`, line: 1 });
    openOlder();

    // Assert
    expect(await older).toEqual({ ok: true });
    expect(editor.shown).toEqual([`${APP}/newer.ts`]);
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
    const withBubbles = bubblesOnScreen();

    // Act
    editor.showBubbles = false;
    await explain("Without a bubble.");

    // Assert
    expect(withBubbles).toEqual(["index.ts:1 Intro."]);
    expect(bubblesOnScreen()).toEqual([]);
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

  describe("an explanation during a tour", () => {
    const steps = [
      {
        file: `${APP}/one.ts`,
        line: 10,
        endLine: 20,
        explanation: "One.",
        highlights: [{ line: 12, narration: "Point." }],
      },
      { file: `${APP}/two.ts`, line: 30, explanation: "Two." },
    ];
    const navigate = (action: string) =>
      send("/walkthrough/navigate", { action });

    // The first step's intro is being read out.
    async function startTour() {
      const voice = fakeVoice();
      editor.voiceEnabled = true;
      editor.autoplay = true;
      await openWindow([APP]);
      await send("/walkthrough", { steps });
      await voice.hears(1);
      return voice;
    }

    test("is read to its end while the tour is paused", async () => {
      // Arrange
      const voice = await startTour();

      // Act
      const reply = await explain("Aside A.", "Aside B.");
      for (let line = 0; line < 3; line++) {
        await voice.hears(line + 1);
        voice.finish[line]?.();
      }
      await Bun.sleep(20);

      // Assert
      expect(voice.heard).toEqual(["One.", "Aside A.", "Aside B."]);
      expect(reply).toEqual({ ok: true, pausedTour: true });
      expect(await send("/walkthrough/status")).toMatchObject({
        paused: true,
        currentStep: 0,
      });
      expect(bubblesOnScreen()).toEqual(["index.ts:1 Intro."]);
    });

    test("gives its place back when the tour goes on", async () => {
      // Arrange
      const voice = await startTour();
      voice.finish[0]?.();
      await voice.hears(2); // the highlight
      await explain("Aside A.", "Aside B.");
      voice.finish[1]?.();
      await voice.hears(3);

      // Act
      await navigate("resume");
      voice.finish[2]?.();
      await voice.hears(4);
      await Bun.sleep(20);

      // Assert
      expect(voice.heard).toEqual(["One.", "Point.", "Aside A.", "Point."]);
      expect(bubblesOnScreen()).toEqual(["one.ts:10 One.\n\n**Point.**"]);
    });

    test("makes way for the next step too", async () => {
      // Arrange
      const voice = await startTour();
      await explain("Aside.");
      voice.finish[0]?.();

      // Act
      await send("/walkthrough/navigate", { action: "goto", step: 1 });
      voice.finish[1]?.();
      await voice.hears(3);

      // Assert
      expect(voice.heard).toEqual(["One.", "Aside.", "Two."]);
      expect(bubblesOnScreen()).toEqual(["two.ts:30 Two."]);
    });

    // The file doesn't open until the returned function is called.
    function makeSlow(file: string): () => void {
      let open = () => {};
      editor.opening.set(
        `${APP}/${file}`,
        new Promise((resolve) => {
          open = resolve;
        }),
      );
      return open;
    }

    test("isn't held up by a file that the tour is still opening", async () => {
      // Arrange
      const voice = fakeVoice();
      editor.voiceEnabled = true;
      await openWindow([APP]);
      const openTourFile = makeSlow("one.ts");
      await send("/walkthrough", { steps });

      // Act
      await explain("Aside.");
      openTourFile();
      await Bun.sleep(20);

      // Assert
      expect(bubblesOnScreen()).toEqual(["index.ts:1 Intro."]);
      expect(editor.shown.at(-1)).toBe(`${APP}/index.ts`);
      expect(voice.heard).toEqual(["Aside."]);
    });

    test("keeps the editor when the tour was about to go on", async () => {
      // Arrange
      const voice = await startTour();
      voice.finish[0]?.();
      await voice.hears(2); // the highlight
      await explain("First aside.");
      voice.finish[1]?.();
      const openTourFile = makeSlow("one.ts");
      await navigate("resume");
      voice.finish[2]?.();
      await Bun.sleep(5);

      // Act
      await explain("Second aside.");
      openTourFile();
      await Bun.sleep(20);

      // Assert
      expect(bubblesOnScreen()).toEqual(["index.ts:1 Intro."]);
      expect(editor.shown.at(-1)).toBe(`${APP}/index.ts`);
    });

    test("is gone once the tour has moved on, even if that is paused again at once", async () => {
      // Arrange
      const voice = await startTour();
      await explain("Aside.");

      // Act
      await send("/walkthrough/navigate", { action: "goto", step: 1 });
      await navigate("pause");
      voice.finish[0]?.();
      voice.finish[1]?.();
      await Bun.sleep(20);

      // Assert
      expect(bubblesOnScreen()).toEqual(["two.ts:30 Two."]);
    });

    test("stays when the tour is paused once more", async () => {
      // Arrange
      const voice = await startTour();
      await explain("Aside.");

      // Act
      await navigate("pause");
      voice.finish[0]?.();
      await Bun.sleep(20);

      // Assert
      expect(bubblesOnScreen()).toEqual(["index.ts:1 Intro."]);
    });

    test("keeps its bubble when other code is shown while it opens", async () => {
      // Arrange
      fakeVoice();
      await openWindow([APP]);
      const openFile = makeSlow("index.ts");
      const reply = explain("Aside.");
      await Bun.sleep(5);

      // Act
      await send("/open", { file: `${APP}/other.ts`, line: 1 });
      openFile();
      await reply;

      // Assert
      expect(bubblesOnScreen()).toEqual(["index.ts:1 Intro."]);
      expect(editor.shown).toEqual([`${APP}/other.ts`]);
    });

    test("keeps its bubble when the tour was stopped just before", async () => {
      // Arrange
      const voice = await startTour();

      // Act
      await navigate("stop");
      await explain("Aside.");
      voice.finish[0]?.(); // only now does the tour notice the stop
      await Bun.sleep(20);

      // Assert
      expect(bubblesOnScreen()).toEqual(["index.ts:1 Intro."]);
    });

    describe("once the tour has finished", () => {
      // All of it has been read out, and its last bubble is still on screen.
      async function finishTour() {
        const voice = await startTour();
        for (let line = 0; line < 3; line++) {
          await voice.hears(line + 1);
          voice.finish[line]?.();
        }
        await Bun.sleep(20);
        expect(bubblesOnScreen()).toEqual(["two.ts:30 Two."]);
      }

      test("takes its place, with no tour to go back to", async () => {
        // Arrange
        await finishTour();

        // Act
        const reply = await explain("Aside.");
        await Bun.sleep(20);

        // Assert
        expect(reply).toEqual({ ok: true });
        expect(bubblesOnScreen()).toEqual(["index.ts:1 Intro."]);
        expect(await send("/walkthrough/status")).toMatchObject({
          active: false,
        });
      });

      test("clearing the bubbles dismisses the tour as well", async () => {
        // Arrange
        await finishTour();

        // Act
        await send("/clear");

        // Assert
        expect(bubblesOnScreen()).toEqual([]);
        expect(await send("/walkthrough/status")).toMatchObject({
          active: false,
        });
      });
    });

    test("says that the tour is paused, even if it couldn't be shown", async () => {
      // Arrange
      await startTour();
      const missing = Promise.reject(new Error("no such file"));
      missing.catch(() => {});
      editor.opening.set(`${APP}/missing.ts`, missing);

      // Act
      const reply = await send("/explain", {
        file: `${APP}/missing.ts`,
        line: 1,
        explanation: "Aside.",
      });

      // Assert
      expect(reply).toMatchObject({ ok: false, pausedTour: true });
      expect(reply.error).toContain("no such file");
      expect(await explain("Aside.")).toEqual({ ok: true, pausedTour: true });
      expect(bubblesOnScreen()).toEqual(["index.ts:1 Intro."]);
    });

    test("doesn't appear any more after a clear", async () => {
      // Arrange
      fakeVoice();
      await openWindow([APP]);
      const openFile = makeSlow("index.ts");
      const reply = explain("Aside.");
      await Bun.sleep(5);

      // Act
      await send("/clear");
      openFile();
      await reply;

      // Assert
      expect(bubblesOnScreen()).toEqual([]);
    });

    test("is paused for and reported when told to be quiet for another window", async () => {
      // Arrange
      await startTour();

      // Act
      const replies = [await send("/quiet"), await send("/quiet")];
      await navigate("stop");
      replies.push(await send("/quiet"));

      // Assert
      expect(replies.map(({ pausedTour }) => pausedTour)).toEqual([
        true,
        true,
        false,
      ]);
    });

    test("is removed with the tour", async () => {
      // Arrange
      const voice = await startTour();
      await explain("Aside.");
      voice.finish[0]?.();

      // Act
      await navigate("stop");
      voice.finish[1]?.();
      await Bun.sleep(20);

      // Assert
      expect(bubblesOnScreen()).toEqual([]);
    });

    test("leaves the tour alone if it is refused", async () => {
      // Arrange
      await startTour();

      // Act
      const reply = await send("/explain", {
        file: "/elsewhere/other.ts",
        line: 1,
        explanation: "Aside.",
      });

      // Assert
      expect(reply.error).toContain("/elsewhere/other.ts");
      expect(await send("/walkthrough/status")).toMatchObject({
        active: true,
        paused: false,
      });
      expect(bubblesOnScreen()).toEqual(["one.ts:10 One."]);
    });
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
      drawn: [] as string[],
      show(file: string, line: number) {
        bubbles.drawn.push(`${file}:${line}`);
        return file === "slow.ts" ? opening : undefined;
      },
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

  test("draws the bubble of the step it is on, however quickly it got there", async () => {
    // Arrange
    fakeVoice();
    const { tour, openFile, bubbles } = await startTour();
    const step = {
      file: "next.ts",
      line: 3,
      endLine: 9,
      explanation: "Intro.",
      highlights: [{ line: 4, narration: "Point." }],
    };

    // Act
    tour.start([step]);
    tour.next();
    openFile();
    await Bun.sleep(20);

    // Assert
    expect(bubbles.drawn.at(-1)).toBe("next.ts:3");
    expect(bubbles.text).toContain("Point.");
  });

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

    test("doesn't start waiting if it was already told to move on", async () => {
      // Arrange
      const voice = fakeVoice();
      let openFile = () => {};
      const bubbles = {
        show: () => {},
        updateBubble() {},
        clearSelection() {},
        clear() {},
      };
      const tour = createWalkthrough(
        { subscriptions: [] },
        bubbles,
        () => ({ ...config, autoplayDelay: 60_000 }),
        { info() {}, error() {} },
      );
      tour.start([
        { file: "a.ts", line: 1, explanation: "First." },
        { file: "b.ts", line: 1, explanation: "Second." },
      ]);
      await voice.hears(1);
      voice.finish[0]?.();
      await Bun.sleep(5); // waiting after the first step
      tour.giveWay();
      bubbles.show = () =>
        new Promise<void>((resolve) => {
          openFile = resolve;
        });
      tour.resume();
      await Bun.sleep(5); // its bubble is being drawn again

      // Act
      tour.next();
      bubbles.show = () => {};
      openFile();
      await Bun.sleep(20);

      // Assert
      expect(voice.heard).toEqual(["First.", "Second."]);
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
