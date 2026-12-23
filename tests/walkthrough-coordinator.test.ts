import { describe, expect, test } from "bun:test";
import {
  createWalkthroughCoordinator,
  type WalkthroughConfig,
  type WalkthroughState,
  type WalkthroughStep,
} from "../vscode-extension/src/walkthrough-coordinator";

function makeConfig(
  overrides: Partial<WalkthroughConfig> = {},
): () => WalkthroughConfig {
  return () => ({
    voice: "en-US-MichelleNeural",
    voiceEnabled: true,
    autoplay: false,
    ...overrides,
  });
}

function makeStep(overrides: Partial<WalkthroughStep> = {}): WalkthroughStep {
  return {
    file: "/test/file.ts",
    line: 1,
    endLine: 100,
    explanation: "Test explanation",
    highlights: [{ line: 5, narration: "Default highlight" }],
    ...overrides,
  };
}

// Code blocks are shown but never read out.
const CODE_BLOCK = "```ts\nrun();\n```";

function makeSUT(config = makeConfig()) {
  const sut = createWalkthroughCoordinator(config);
  const iter = sut[Symbol.asyncIterator]();

  async function pull(): Promise<WalkthroughState> {
    const { value } = await iter.next();
    return value;
  }

  return { sut, pull };
}

async function expectNothing(pull: () => Promise<WalkthroughState>) {
  const timeout = new Promise<string>((r) =>
    setTimeout(() => r("timeout"), 50),
  );
  const next = pull().then(() => "state");
  expect(await Promise.race([timeout, next])).toBe("timeout");
}

describe("WalkthroughCoordinator", () => {
  describe("start", () => {
    test("swallows the auto-advance of the narration it cut off", async () => {
      // Arrange
      const { sut, pull } = makeSUT();
      sut.start([makeStep()]);
      await pull(); // show, still narrating

      // Act
      sut.start([makeStep({ file: "/test/new.ts" })]);
      sut.next("auto"); // the cut-off narration ends

      // Assert
      const state = await pull();
      expect(state).toMatchObject({ phase: "show", file: "/test/new.ts" });
    });

    test("keeps auto-advancing after an earlier tour has ended", async () => {
      // Arrange
      const { sut, pull } = makeSUT();
      sut.start([makeStep()]);
      await pull(); // show
      sut.stop();
      sut.next("auto"); // the cut-off narration ends
      await pull(); // inactive
      sut.next("auto");

      // Act
      sut.start([makeStep()]);
      await pull(); // show
      sut.next("auto");

      // Assert
      const state = await pull();
      expect(state.phase).toBe("highlight");
    });
  });

  describe("next(auto)", () => {
    test("advances through highlights", async () => {
      // Arrange
      const { sut, pull } = makeSUT();
      sut.start([makeStep()]);
      await pull(); // show

      // Act
      sut.next("auto");

      // Assert
      const state = await pull();
      expect(state.phase).toBe("highlight");
    });

    test("stays at idle when autoplay is off", async () => {
      // Arrange
      const { sut, pull } = makeSUT(makeConfig({ autoplay: false }));
      sut.start([makeStep(), makeStep()]);
      await pull(); // show
      sut.next("auto");
      await pull(); // highlight
      sut.next("auto");
      await pull(); // idle

      // Act
      sut.next("auto");

      // Assert
      await expectNothing(pull);
    });

    test("advances past idle when autoplay is on", async () => {
      // Arrange
      const { sut, pull } = makeSUT(makeConfig({ autoplay: true }));
      sut.start([makeStep(), makeStep()]);
      await pull(); // step 0 show
      sut.next("auto");
      await pull(); // step 0 highlight
      sut.next("auto");
      await pull(); // step 0 idle

      // Act
      sut.next("auto");

      // Assert
      const state = await pull();
      expect(state.stepIndex).toBe(1);
      expect(state.phase).toBe("show");
    });

    test("stays on the step when voice is off", async () => {
      // Arrange
      const { sut, pull } = makeSUT(
        makeConfig({ voiceEnabled: false, autoplay: true }),
      );
      sut.start([makeStep(), makeStep()]);
      await pull(); // show

      // Act
      sut.next("auto");

      // Assert
      await expectNothing(pull);
    });

    test("waits on a step shown without voice, even if voice is turned on meanwhile", async () => {
      // Arrange
      const config = makeConfig({ voiceEnabled: false, autoplay: true })();
      const { sut, pull } = makeSUT(() => config);
      sut.start([makeStep(), makeStep()]);
      await pull();

      // Act
      config.voiceEnabled = true;
      sut.next("auto");

      // Assert
      await expectNothing(pull);
    });

    test("leaves a step on a single Next when voice is off", async () => {
      // Arrange
      const { sut, pull } = makeSUT(
        makeConfig({ voiceEnabled: false, autoplay: true }),
      );
      sut.start([makeStep({ highlights: undefined }), makeStep()]);
      await pull(); // step 0 show
      sut.next("auto"); // holds, nothing narrated

      // Act
      sut.next("manual");

      // Assert
      const state = await pull();
      expect(state).toMatchObject({ stepIndex: 1, phase: "show" });
    });

    test("goes straight to the highlights of a step without an explanation", async () => {
      // Arrange
      const { sut, pull } = makeSUT();
      sut.start([makeStep({ explanation: undefined })]);
      const shown = await pull();

      // Act
      sut.next("auto");

      // Assert
      expect(shown).toMatchObject({ phase: "show", speak: null });
      expect(await pull()).toMatchObject({
        phase: "highlight",
        speak: "Default highlight",
      });
    });

    test("stays on a step that has nothing to narrate", async () => {
      // Arrange
      const { sut, pull } = makeSUT(makeConfig({ autoplay: true }));
      const silent = { explanation: undefined, highlights: undefined };
      sut.start([makeStep(silent), makeStep()]);
      await pull(); // show

      // Act
      sut.next("auto");

      // Assert
      await expectNothing(pull);
    });

    test("stays on a step whose explanation is only a code block", async () => {
      // Arrange
      const { sut, pull } = makeSUT(makeConfig({ autoplay: true }));
      const codeOnly = { explanation: CODE_BLOCK, highlights: undefined };
      sut.start([makeStep(codeOnly), makeStep()]);
      await pull(); // show

      // Act
      sut.next("auto");

      // Assert
      await expectNothing(pull);
    });

    test("stays on a last highlight that is only a code block", async () => {
      // Arrange
      const { sut, pull } = makeSUT(makeConfig({ autoplay: true }));
      const codeLast = { highlights: [{ line: 5, narration: CODE_BLOCK }] };
      sut.start([makeStep(codeLast), makeStep()]);
      await pull(); // show
      sut.next("auto");
      await pull(); // highlight

      // Act
      sut.next("auto");

      // Assert
      await expectNothing(pull);
    });

    test("overwrites stale state after manual prev", async () => {
      // Arrange
      const { sut, pull } = makeSUT();
      sut.start([
        makeStep({
          highlights: [
            { line: 5, narration: "First" },
            { line: 10, narration: "Second" },
          ],
        }),
      ]);
      await pull(); // show
      sut.next("auto"); // pushes highlight 1 into slot
      sut.prev("manual"); // overwrites slot with show

      // Assert
      const state = await pull();
      expect(state.phase).toBe("show");
    });
  });

  describe("next(manual)", () => {
    test("advances past idle regardless of autoplay", async () => {
      // Arrange
      const { sut, pull } = makeSUT(makeConfig({ autoplay: false }));
      sut.start([makeStep(), makeStep()]);
      await pull(); // show
      sut.next("auto");
      await pull(); // highlight
      sut.next("auto");
      await pull(); // idle

      // Act
      sut.next("manual");

      // Assert
      const state = await pull();
      expect(state.stepIndex).toBe(1);
    });

    test("keeps auto-advancing when pressed at rest", async () => {
      // Arrange
      const { sut, pull } = makeSUT(makeConfig({ autoplay: false }));
      sut.start([makeStep(), makeStep()]);
      await pull(); // step 0 show
      sut.next("auto");
      await pull(); // step 0 highlight
      sut.next("auto");
      await pull(); // step 0 idle
      sut.next("auto"); // holds at idle, nothing left narrating

      // Act
      sut.next("manual");
      await pull(); // step 1 show
      sut.next("auto");

      // Assert
      const state = await pull();
      expect(state).toMatchObject({ stepIndex: 1, phase: "highlight" });
    });

    test("goes to the next highlight while the step has one", async () => {
      // Arrange
      const { sut, pull } = makeSUT(makeConfig({ autoplay: true }));
      sut.start([makeStep(), makeStep()]);
      await pull(); // step 0 show, still narrating

      // Act
      sut.next("manual");

      // Assert
      const state = await pull();
      expect(state).toMatchObject({ stepIndex: 0, phase: "highlight" });
    });

    test("leaves a step on a single press with voice and autoplay off", async () => {
      // Arrange
      const { sut, pull } = makeSUT(
        makeConfig({ voiceEnabled: false, autoplay: false }),
      );
      sut.start([makeStep({ highlights: undefined }), makeStep()]);
      await pull(); // step 0 show
      sut.next("auto"); // holds, nothing narrated

      // Act
      sut.next("manual");

      // Assert
      const state = await pull();
      expect(state).toMatchObject({ stepIndex: 1, phase: "show" });
    });

    test("reports the new step right away when autoplay is on", async () => {
      // Arrange
      const { sut, pull } = makeSUT(makeConfig({ autoplay: true }));
      sut.start([makeStep({ highlights: undefined }), makeStep()]);
      await pull(); // step 0 show, still narrating

      // Act
      sut.next("manual");

      // Assert
      expect(sut.status().currentStep).toBe(1);
    });

    test("rests at the end of a step it cut short when autoplay is off", async () => {
      // Arrange
      const { sut, pull } = makeSUT(makeConfig({ autoplay: false }));
      sut.start([makeStep({ highlights: undefined }), makeStep()]);
      await pull(); // step 0 show, still narrating

      // Act
      sut.next("manual");

      // Assert
      const state = await pull();
      expect(state).toMatchObject({ stepIndex: 0, phase: "idle" });
    });

    test("stops at the end", async () => {
      // Arrange
      const { sut, pull } = makeSUT();
      sut.start([makeStep()]);
      await pull(); // show
      sut.next("auto");
      await pull(); // highlight
      sut.next("auto");
      await pull(); // idle

      // Act
      sut.next("manual");

      // Assert
      const state = await pull();
      expect(state.phase).toBe("inactive");
    });
  });

  describe("the end of a tour", () => {
    // The last line of the last step is being read out.
    async function readLastLine() {
      const { sut, pull } = makeSUT(makeConfig({ autoplay: true }));
      sut.start([makeStep()]);
      await pull(); // show
      sut.next("auto");
      await pull(); // highlight
      return { sut, pull };
    }

    test("stays on screen, with Dismiss instead of Next", async () => {
      // Arrange
      const { sut, pull } = await readLastLine();

      // Act
      sut.next("auto");
      const state = await pull();
      sut.next("auto");

      // Assert
      await expectNothing(pull);
      expect(sut.status()).toMatchObject({ active: true, currentStep: 0 });
      expect(state.bubble?.text).toContain("Shift+↓` **Dismiss**");
      expect(state.bubble?.text).toContain("Shift+←` **Prev**");
      expect(state.bubble?.text).not.toMatch(/\*\*(Next|Pause|Stop)\*\*/);
    });

    test("is one press of Next away while the last line is read, and one more dismisses it", async () => {
      // Arrange
      const { sut, pull } = await readLastLine();

      // Act
      sut.next("manual");
      const first = await pull();
      sut.next("auto"); // end of the line it cut off
      sut.next("manual");
      const second = await pull();

      // Assert
      expect(first.phase).toBe("idle");
      expect(second.phase).toBe("inactive");
    });

    test("leaves nothing to pause", async () => {
      // Arrange
      const { sut, pull } = await readLastLine();
      sut.next("auto");
      await pull(); // idle

      // Act
      const result = sut.pause();

      // Assert
      expect(result.ok).toBe(false);
      expect(sut.status().paused).toBe(false);
    });
  });

  describe("prev(manual)", () => {
    test("goes back one highlight", async () => {
      // Arrange
      const { sut, pull } = makeSUT();
      sut.start([
        makeStep({
          highlights: [
            { line: 5, narration: "First" },
            { line: 10, narration: "Second" },
          ],
        }),
      ]);
      await pull(); // show
      sut.next("auto");
      await pull(); // highlight 1
      sut.next("auto");
      await pull(); // highlight 2

      // Act
      sut.prev("manual");

      // Assert
      const state = await pull();
      expect(state.phase).toBe("highlight");
      expect(state.speak).toBe("First");
    });

    test("at idle jumps to previous step", async () => {
      // Arrange
      const { sut, pull } = makeSUT(makeConfig({ autoplay: true }));
      sut.start([makeStep(), makeStep()]);
      await pull(); // step 0 show
      sut.next("auto");
      await pull(); // step 0 highlight
      sut.next("auto");
      await pull(); // step 0 idle
      sut.next("auto"); // autoplay → step 1 show
      await pull();
      sut.next("auto");
      await pull(); // step 1 highlight
      sut.next("auto");
      await pull(); // step 1 idle

      // Act
      sut.prev("manual");

      // Assert
      const state = await pull();
      expect(state.stepIndex).toBe(0);
      expect(state.phase).toBe("show");
    });

    test("at show jumps to previous step", async () => {
      // Arrange
      const { sut, pull } = makeSUT(makeConfig({ autoplay: true }));
      sut.start([makeStep(), makeStep()]);
      await pull();
      sut.next("auto");
      await pull();
      sut.next("auto");
      await pull(); // step 0 idle
      sut.next("auto"); // autoplay → step 1 show
      await pull();

      // Act
      sut.prev("manual");

      // Assert
      const state = await pull();
      expect(state.stepIndex).toBe(0);
      expect(state.phase).toBe("show");
    });

    for (const explanation of [undefined, "```\ncode\n```"]) {
      test(`leaves a step whose intro has nothing to read out (${explanation ? "only code" : "none"})`, async () => {
        // Arrange
        const { sut, pull } = makeSUT();
        sut.start([makeStep(), makeStep({ explanation })]);
        await pull();
        sut.goto(1);
        sut.next("auto"); // end of the line it cut off
        await pull(); // the silent intro
        sut.next("auto");
        await pull(); // first highlight

        // Act
        sut.prev("manual");

        // Assert
        expect(await pull()).toMatchObject({ stepIndex: 0, phase: "show" });
      });
    }

    test("passes over a highlight with nothing to read out", async () => {
      // Arrange
      const { sut, pull } = makeSUT();
      sut.start([
        makeStep({
          highlights: [
            { line: 1, narration: "First." },
            { line: 2, narration: "```\ncode\n```" },
            { line: 3, narration: "Third." },
          ],
        }),
      ]);
      for (let i = 0; i < 3; i++) {
        await pull();
        sut.next("auto");
      }
      await pull(); // third highlight

      // Act
      sut.prev("manual");

      // Assert
      expect(await pull()).toMatchObject({
        phase: "highlight",
        selection: { line: 1 },
      });
    });

    test("goes to the intro when voice is off, since the tour waits there", async () => {
      // Arrange
      const { sut, pull } = makeSUT(makeConfig({ voiceEnabled: false }));
      sut.start([makeStep(), makeStep({ explanation: undefined })]);
      await pull();
      sut.goto(1);
      await pull();
      sut.next("manual");
      await pull(); // first highlight

      // Act
      sut.prev("manual");

      // Assert
      expect(await pull()).toMatchObject({ stepIndex: 1, phase: "show" });
    });

    test("replays the first step's intro, then carries on", async () => {
      // Arrange
      const { sut, pull } = makeSUT();
      sut.start([makeStep({ highlights: undefined }), makeStep()]);
      const intro = await pull();

      // Act
      sut.prev("manual");
      sut.next("auto"); // end of the intro it cut off
      const replayed = await pull();
      sut.next("auto"); // end of the replay
      const after = await pull();

      // Assert
      expect(replayed).toEqual(intro);
      expect(after).toMatchObject({ stepIndex: 0, phase: "idle" });
    });

    test("replays the first step once it has finished", async () => {
      // Arrange
      const { sut, pull } = makeSUT(makeConfig({ autoplay: false }));
      sut.start([makeStep({ highlights: undefined }), makeStep()]);
      const intro = await pull();
      sut.next("auto");
      await pull(); // idle
      sut.next("auto"); // rests there, autoplay is off

      // Act
      sut.prev("manual");

      // Assert
      expect(await pull()).toEqual(intro);
    });
  });

  describe("restart", () => {
    test("jumps to first highlight of current step", async () => {
      // Arrange
      const { sut, pull } = makeSUT();
      sut.start([
        makeStep({
          highlights: [
            { line: 5, narration: "First" },
            { line: 10, narration: "Second" },
          ],
        }),
      ]);
      await pull(); // show
      sut.next("auto");
      await pull(); // highlight 1
      sut.next("auto");
      await pull(); // highlight 2

      // Act
      sut.restart();

      // Assert
      const state = await pull();
      expect(state.phase).toBe("highlight");
      expect(state.speak).toBe("First");
    });
  });

  describe("stop", () => {
    test("emits inactive", async () => {
      // Arrange
      const { sut, pull } = makeSUT();
      sut.start([makeStep()]);
      await pull();

      // Act
      sut.stop();

      // Assert
      const state = await pull();
      expect(state).toMatchObject({ phase: "inactive", bubble: null });
    });

    test("next after stop is no-op", async () => {
      // Arrange
      const { sut, pull } = makeSUT();
      sut.start([makeStep()]);
      await pull();
      sut.stop();
      await pull(); // inactive

      // Act
      sut.next("auto");

      // Assert
      await expectNothing(pull);
    });
  });

  describe("validation", () => {
    test("throws when highlight is outside step range", () => {
      // Arrange
      const { sut } = makeSUT();

      // Act + Assert
      expect(() =>
        sut.start([
          makeStep({
            line: 10,
            endLine: 20,
            highlights: [{ line: 50, narration: "Outside" }],
          }),
        ]),
      ).toThrow(/outside step range/);
    });
  });

  describe("controls", () => {
    test("every state has controls in bubble", async () => {
      // Arrange
      const { sut, pull } = makeSUT();
      sut.start([makeStep()]);
      const show = await pull();
      sut.next("auto");
      const hl = await pull();

      // Assert
      expect(show.bubble?.text).toContain("**Next**");
      expect(hl.bubble?.text).toContain("**Next**");
    });
  });

  describe("status label", () => {
    test("show phase shows step number only", async () => {
      // Arrange
      const { sut, pull } = makeSUT();
      sut.start([makeStep(), makeStep(), makeStep()]);

      // Act
      const state = await pull();

      // Assert
      expect(state.statusLabel).toContain("Step 1/3");
      expect(state.statusLabel).not.toContain("Highlight");
    });

    test("highlight phase shows step and highlight number", async () => {
      // Arrange
      const { sut, pull } = makeSUT();
      sut.start([
        makeStep({
          highlights: [
            { line: 5, narration: "First" },
            { line: 10, narration: "Second" },
            { line: 15, narration: "Third" },
          ],
        }),
      ]);
      await pull(); // show
      sut.next("auto");
      await pull(); // highlight 1
      sut.next("auto");

      // Act
      const state = await pull(); // highlight 2

      // Assert
      expect(state.statusLabel).toContain("Step 1/1");
      expect(state.statusLabel).toContain("Highlight 2/3");
    });

    test("idle phase shows step number only", async () => {
      // Arrange
      const { sut, pull } = makeSUT();
      sut.start([makeStep()]);
      await pull(); // show
      sut.next("auto");
      await pull(); // highlight
      sut.next("auto");

      // Act
      const state = await pull(); // idle

      // Assert
      expect(state.statusLabel).toContain("Step 1/1");
      expect(state.statusLabel).not.toContain("Highlight");
    });

    test("paused tour says so", async () => {
      // Arrange
      const { sut, pull } = makeSUT();
      sut.start([makeStep({ title: "Setup" }), makeStep()]);
      await pull(); // show

      // Act
      sut.pause();

      // Assert
      const state = await pull();
      expect(state.statusLabel).toContain("Paused");
      expect(state.statusLabel).toContain("Step 1/2");
      expect(state.statusLabel).toContain("Setup");
    });
  });

  describe("pause", () => {
    test("emits the current position without speech", async () => {
      // Arrange
      const { sut, pull } = makeSUT();
      sut.start([makeStep()]);
      await pull(); // show
      sut.next("auto");
      await pull(); // highlight

      // Act
      const result = sut.pause();

      // Assert
      expect(result).toEqual({ ok: true });
      const state = await pull();
      expect(state).toMatchObject({
        phase: "highlight",
        paused: true,
        speak: null,
      });
    });

    test("ignores auto-advance while paused", async () => {
      // Arrange
      const { sut, pull } = makeSUT(makeConfig({ autoplay: true }));
      sut.start([makeStep(), makeStep()]);
      await pull(); // show
      sut.pause();
      await pull(); // paused

      // Act
      sut.next("auto");

      // Assert
      await expectNothing(pull);
    });

    test("fails when no tour is running", () => {
      // Arrange
      const { sut } = makeSUT();

      // Act
      const result = sut.pause();

      // Assert
      expect(result).toEqual({ ok: false, error: "No walkthrough is running" });
    });
  });

  describe("resume", () => {
    test("replays the current narration", async () => {
      // Arrange
      const { sut, pull } = makeSUT();
      sut.start([
        makeStep({
          highlights: [
            { line: 5, narration: "First" },
            { line: 10, narration: "Second" },
          ],
        }),
      ]);
      await pull(); // show
      sut.next("auto");
      await pull(); // highlight 1
      sut.next("auto");
      await pull(); // highlight 2
      sut.pause();
      await pull(); // paused

      // Act
      const result = sut.resume();

      // Assert
      expect(result).toEqual({ ok: true });
      const state = await pull();
      expect(state).toMatchObject({
        phase: "highlight",
        paused: false,
        speak: "Second",
      });
    });

    test("auto-advances after the replay", async () => {
      // Arrange
      const { sut, pull } = makeSUT();
      sut.start([makeStep()]);
      await pull(); // show
      sut.pause();
      await pull(); // paused
      sut.resume();
      await pull(); // show replay

      // Act
      sut.next("auto");

      // Assert
      const state = await pull();
      expect(state.phase).toBe("highlight");
    });

    test("swallows the auto-advance of the narration the pause cut off", async () => {
      // Arrange
      const { sut, pull } = makeSUT();
      sut.start([makeStep()]);
      await pull(); // show, still narrating

      // Act
      sut.pause();
      sut.resume();
      sut.next("auto"); // the cut-off narration ends

      // Assert
      const state = await pull();
      expect(state.phase).toBe("show");
    });

    test("auto-advances when paused right after a manual step", async () => {
      // Arrange
      const { sut, pull } = makeSUT();
      sut.start([makeStep()]);
      await pull(); // show
      sut.next("manual");
      await pull(); // highlight
      sut.pause();
      await pull(); // paused
      sut.resume();
      await pull(); // highlight replay

      // Act
      sut.next("auto");

      // Assert
      const state = await pull();
      expect(state.phase).toBe("idle");
    });

    test("fails when no tour is running", () => {
      // Arrange
      const { sut } = makeSUT();

      // Act
      const result = sut.resume();

      // Assert
      expect(result).toEqual({ ok: false, error: "No walkthrough is running" });
    });
  });

  describe("next(manual) while paused", () => {
    test("resumes at the next position and keeps auto-advancing", async () => {
      // Arrange
      const { sut, pull } = makeSUT();
      sut.start([makeStep()]);
      await pull(); // show
      sut.pause();
      await pull(); // paused
      sut.next("manual");
      const moved = await pull(); // highlight

      // Act
      sut.next("auto");

      // Assert
      expect(moved).toMatchObject({
        phase: "highlight",
        paused: false,
        speak: "Default highlight",
      });
      const state = await pull();
      expect(state.phase).toBe("idle");
    });
  });

  describe("goto", () => {
    test("jumps to the start of a step", async () => {
      // Arrange
      const { sut, pull } = makeSUT();
      sut.start([makeStep(), makeStep(), makeStep()]);
      await pull(); // step 0 show

      // Act
      const result = sut.goto(2);

      // Assert
      expect(result).toEqual({ ok: true });
      const state = await pull();
      expect(state).toMatchObject({ stepIndex: 2, phase: "show" });
    });

    test("swallows the auto-advance of the narration it cut off", async () => {
      // Arrange
      const { sut, pull } = makeSUT();
      sut.start([makeStep(), makeStep()]);
      await pull(); // step 0 show
      sut.goto(1);
      await pull(); // step 1 show

      // Act
      sut.next("auto");

      // Assert
      await expectNothing(pull);
    });

    test("resumes a paused tour", async () => {
      // Arrange
      const { sut, pull } = makeSUT();
      sut.start([makeStep(), makeStep()]);
      await pull(); // step 0 show
      sut.pause();
      await pull(); // paused

      // Act
      sut.goto(1);

      // Assert
      const state = await pull();
      expect(state).toMatchObject({ stepIndex: 1, paused: false });
      expect(state.speak).not.toBeNull();
    });

    test("rejects a step outside the tour", async () => {
      // Arrange
      const { sut, pull } = makeSUT();
      sut.start([makeStep(), makeStep()]);
      await pull();

      // Act
      const result = sut.goto(2);

      // Assert
      expect(result).toEqual({
        ok: false,
        error: "Step 2 is out of range; this tour has steps 0-1",
      });
      await expectNothing(pull);
    });

    test("rejects a step that is not a whole number", async () => {
      // Arrange
      const { sut, pull } = makeSUT();
      sut.start([makeStep(), makeStep()]);
      await pull();

      // Act
      const result = sut.goto(0.5);

      // Assert
      expect(result.ok).toBe(false);
    });

    test("fails when no tour is running", () => {
      // Arrange
      const { sut } = makeSUT();

      // Act
      const result = sut.goto(0);

      // Assert
      expect(result).toEqual({ ok: false, error: "No walkthrough is running" });
    });
  });

  describe("status", () => {
    test("reports no tour when inactive", () => {
      // Arrange
      const { sut } = makeSUT();

      // Act
      const status = sut.status();

      // Assert
      expect(status).toEqual({
        active: false,
        paused: false,
        currentStep: null,
        totalSteps: 0,
        highlight: null,
        title: null,
      });
    });

    test("reports the step and highlight mid-tour", async () => {
      // Arrange
      const { sut, pull } = makeSUT();
      sut.start([
        makeStep(),
        makeStep({
          title: "Routing",
          highlights: [
            { line: 5, narration: "First" },
            { line: 10, narration: "Second" },
          ],
        }),
      ]);
      await pull();
      sut.goto(1);
      await pull(); // step 1 show
      sut.next("manual");
      await pull(); // highlight 1
      sut.next("manual");
      await pull(); // highlight 2

      // Act
      const status = sut.status();

      // Assert
      expect(status).toEqual({
        active: true,
        paused: false,
        currentStep: 1,
        totalSteps: 2,
        highlight: { index: 1, total: 2 },
        title: "Routing",
      });
    });

    test("reports a paused tour", async () => {
      // Arrange
      const { sut, pull } = makeSUT();
      sut.start([makeStep()]);
      await pull();
      sut.pause();
      await pull();

      // Act
      const status = sut.status();

      // Assert
      expect(status).toMatchObject({
        active: true,
        paused: true,
        currentStep: 0,
        highlight: null,
      });
    });

    test("start clears a pause", async () => {
      // Arrange
      const { sut, pull } = makeSUT();
      sut.start([makeStep()]);
      await pull();
      sut.pause();
      await pull();

      // Act
      sut.start([makeStep()]);

      // Assert
      const state = await pull();
      expect(state.paused).toBe(false);
      expect(sut.status().paused).toBe(false);
    });

    test("stop clears a pause", async () => {
      // Arrange
      const { sut, pull } = makeSUT();
      sut.start([makeStep()]);
      await pull();
      sut.pause();
      await pull();

      // Act
      sut.stop();

      // Assert
      const state = await pull();
      expect(state.paused).toBe(false);
      expect(sut.status().paused).toBe(false);
    });
  });

  describe("pause control", () => {
    test("offers Pause while playing", async () => {
      // Arrange
      const { sut, pull } = makeSUT();
      sut.start([makeStep()]);

      // Act
      const state = await pull();

      // Assert
      expect(state.bubble?.text).toContain("Shift+↑` **Pause**");
      expect(state.bubble?.text).not.toContain("**Resume**");
    });

    test("offers Resume while paused", async () => {
      // Arrange
      const { sut, pull } = makeSUT();
      sut.start([makeStep()]);
      await pull();

      // Act
      sut.pause();

      // Assert
      const state = await pull();
      expect(state.bubble?.text).toContain("Shift+↑` **Resume**");
      expect(state.bubble?.text).not.toContain("**Pause**");
    });
  });
});
