import * as vscode from "vscode";
import type { Explanations } from "./explanations";
import { speak, stopSpeaking, untilStopped } from "./tts";
import {
  type ControlResult,
  createWalkthroughCoordinator,
  type WalkthroughConfig,
  type WalkthroughState,
  type WalkthroughStep,
} from "./walkthrough-coordinator";

export type { WalkthroughConfig, WalkthroughStep };

type Result = Record<string, unknown>;

export interface Walkthrough {
  start(steps: WalkthroughStep[]): Result;
  next(): Result;
  prev(): Result;
  goto(step: unknown): Result;
  pause(): Result;
  resume(): Result;
  giveWay(): boolean;
  dismissFinished(): void;
  status(): Result;
  stop(): void;
}

export function createWalkthrough(
  context: vscode.ExtensionContext,
  explanations: Explanations,
  getConfig: () => WalkthroughConfig,
  log: vscode.LogOutputChannel,
): Walkthrough {
  const statusBarItem = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Left,
    100,
  );
  context.subscriptions.push(statusBarItem);

  const coordinator = createWalkthroughCoordinator(getConfig, (msg) =>
    log.info(`[coord] ${msg}`),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("walkthrough.next", () => next()),
    vscode.commands.registerCommand("walkthrough.prev", () => prev()),
    vscode.commands.registerCommand("walkthrough.togglePause", () =>
      coordinator.status().paused ? resume() : pause(),
    ),
    vscode.commands.registerCommand("walkthrough.stop", () => stop()),
  );

  (async () => {
    for await (const state of coordinator) {
      try {
        log.info(
          `state: ${state.phase} step=${state.stepIndex} selection=${JSON.stringify(state.selection)} speak=${!!state.speak}`,
        );
        await renderState(state);
      } catch (err) {
        log.error(`renderState failed: ${err}`);
      }
      // A paused state plays nothing, so there is no narration end to advance from.
      if (!state.paused) coordinator.next("auto");
    }
  })();

  let endWait = () => {};

  function wait(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      endWait = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  }

  // For every control, so that none has to wait for a line or a delay to end.
  function interrupt() {
    stopSpeaking();
    endWait();
  }

  // For those that move the tour, which then takes its place on screen back.
  function goOn() {
    interrupt();
    isCovered = false;
  }

  let drawnStep: number | null = null; // the step whose bubble is on screen
  let isCovered = false; // by an explanation, until the tour goes on

  async function draw(state: WalkthroughState) {
    const { phase, stepIndex, file, position, selection, bubble } = state;
    if (!file || !position || !bubble) return;

    if (phase === "show" || drawnStep !== stepIndex) {
      drawnStep = stepIndex;
      await explanations.show(
        file,
        position.line,
        position.endLine,
        bubble.text,
        bubble.title,
      );
    }
    // At each point, something else may have taken the bubble's place.
    if (phase === "highlight" && selection && drawnStep === stepIndex) {
      await explanations.highlight(file, selection.line, selection.endLine);
    }
    if (phase === "show" || drawnStep !== stepIndex) return;
    explanations.updateBubble(bubble.text);
    if (phase === "idle") explanations.clearSelection();
  }

  async function renderState(state: WalkthroughState) {
    // Opening a file takes a moment, and the user can move on in the meantime.
    const isCurrent = untilStopped();

    void vscode.commands.executeCommand(
      "setContext",
      "walkthrough.active",
      state.phase !== "inactive",
    );

    if (state.phase === "inactive") {
      statusBarItem.hide();
      if (isCovered) return; // the explanation came after the tour ended
      drawnStep = null;
      explanations.clearSelection();
      explanations.clear();
      return;
    }

    if (!isCovered) await draw(state);

    if (state.statusLabel) {
      statusBarItem.text = state.statusLabel;
      statusBarItem.tooltip = "Click to stop walkthrough";
      statusBarItem.command = "walkthrough.stop";
      statusBarItem.show();
    } else {
      statusBarItem.hide();
    }

    if (state.speak && isCurrent()) {
      log.info(`speaking: "${state.speak.slice(0, 50)}..."`);
      await speak(state.speak, getConfig().voice);
      log.info("speak done");
    }

    const { autoplay, autoplayDelay = 0 } = getConfig();
    const movesOn = state.phase === "idle" && !state.paused && autoplay;
    if (movesOn && autoplayDelay > 0 && isCurrent()) await wait(autoplayDelay);
  }

  function start(steps: WalkthroughStep[]): Result {
    log.info(`start: ${steps.length} steps`);
    coordinator.start(steps); // throws when it refuses the tour
    drawnStep = null;
    goOn();
    return { active: true, currentStep: 0, totalSteps: steps.length };
  }

  function next(): Result {
    log.info("next");
    goOn();
    coordinator.next("manual");
    return status();
  }

  function prev(): Result {
    log.info("prev");
    goOn();
    coordinator.prev("manual");
    return status();
  }

  function goto(step: unknown): Result {
    log.info(`goto: ${step}`);
    const { active, totalSteps } = coordinator.status();
    if (active && typeof step !== "number") {
      return {
        ok: false,
        error: `goto needs a step index; this tour has steps 0-${totalSteps - 1}`,
      };
    }
    return control(coordinator.goto(step as number));
  }

  function pause(): Result {
    log.info("pause");
    const result = coordinator.pause();
    if (!result.ok) return result;
    interrupt();
    return status();
  }

  function resume(): Result {
    log.info("resume");
    const { active, paused } = coordinator.status();
    if (active && !paused) return status();
    return control(coordinator.resume());
  }

  // Makes room for an explanation. Tells whether there is a tour to go back to.
  function giveWay(): boolean {
    dismissFinished();
    const isPaused = pause().ok === true;
    drawnStep = null;
    isCovered = true;
    return isPaused;
  }

  // One that hasn't finished yet still has bubbles to show, so it goes on.
  function dismissFinished() {
    if (coordinator.isFinished()) coordinator.stop();
  }

  function control(result: ControlResult): Result {
    if (!result.ok) return result;
    goOn();
    return status();
  }

  function status(): Result {
    return { ok: true, ...coordinator.status() };
  }

  function stop() {
    log.info("stop");
    goOn();
    coordinator.stop();
  }

  return {
    start,
    next,
    prev,
    goto,
    pause,
    resume,
    giveWay,
    dismissFinished,
    status,
    stop,
  };
}
