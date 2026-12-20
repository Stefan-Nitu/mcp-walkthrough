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

  let drawnStep: number | null = null; // the step whose bubble is on screen
  let isCovered = false; // by an explanation, until the tour goes on

  async function draw(state: WalkthroughState, isCurrent: () => boolean) {
    const { phase, stepIndex, file, position, selection, bubble } = state;
    if (!file || !position || !bubble) return;
    isCovered = false;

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
    if (phase === "highlight" && selection) {
      await explanations.highlight(file, selection.line, selection.endLine);
    }
    // Something else may have taken the bubble's place by now.
    if (phase === "show" || !isCurrent()) return;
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
      drawnStep = null;
      isCovered = false;
      explanations.clearSelection();
      explanations.clear();
      statusBarItem.hide();
      return;
    }

    if (!isCovered || !state.paused) await draw(state, isCurrent);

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
    if (movesOn && autoplayDelay > 0) await wait(autoplayDelay);
  }

  function start(steps: WalkthroughStep[]): Result {
    log.info(`start: ${steps.length} steps`);
    coordinator.start(steps); // throws when it refuses the tour
    drawnStep = null;
    interrupt();
    return { active: true, currentStep: 0, totalSteps: steps.length };
  }

  function next(): Result {
    log.info("next");
    interrupt();
    coordinator.next("manual");
    return status();
  }

  function prev(): Result {
    log.info("prev");
    interrupt();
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
    return control(coordinator.pause());
  }

  function resume(): Result {
    log.info("resume");
    const { active, paused } = coordinator.status();
    if (active && !paused) return status();
    return control(coordinator.resume());
  }

  // Makes room for an explanation, and tells whether there was a tour to pause.
  function giveWay(): boolean {
    if (!coordinator.status().active) return false;
    pause();
    drawnStep = null;
    isCovered = true;
    return true;
  }

  function control(result: ControlResult): Result {
    if (!result.ok) return result;
    interrupt();
    return status();
  }

  function status(): Result {
    return { ok: true, ...coordinator.status() };
  }

  function stop() {
    log.info("stop");
    interrupt();
    coordinator.stop();
  }

  return { start, next, prev, goto, pause, resume, giveWay, status, stop };
}
