import type * as http from "node:http";
import * as vscode from "vscode";
import { type BridgeSocket, openBridgeSocket } from "./bridge-sockets";
import { getConfig, updateConfig } from "./config";
import { assertInWorkspace, getSelection, openFileAtLine } from "./editor";
import { createExplanations } from "./explanations";
import {
  cleanupTts,
  speak,
  stopSpeaking,
  stripMarkdown,
  untilStopped,
} from "./tts";
import type { WalkthroughStep } from "./walkthrough";
import { createWalkthrough } from "./walkthrough";

let walkthroughInstance: ReturnType<typeof createWalkthrough> | undefined;

const log = vscode.window.createOutputChannel("Walkthrough", { log: true });

export function activate(context: vscode.ExtensionContext) {
  context.subscriptions.push(log);
  const explanations = createExplanations(context);
  const walkthrough = createWalkthrough(context, explanations, getConfig, log);
  walkthroughInstance = walkthrough;

  const folders = () =>
    (vscode.workspace.workspaceFolders ?? []).map(({ uri }) => uri.fsPath);
  if (folders().length === 0) {
    vscode.window.showWarningMessage(
      "Walkthrough bridge: no workspace folder open",
    );
    return;
  }

  async function handleRequest(
    url: string,
    data: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    switch (url) {
      case "/open":
        await openFileAtLine(
          data.file as string,
          data.line as number,
          data.endLine as number | undefined,
          data.startChar as number | undefined,
          data.endChar as number | undefined,
        );
        return { ok: true };

      case "/explain": {
        assertInWorkspace(data.file as string);
        const pausedTour = walkthrough.giveWay();
        stopSpeaking();
        const isCurrent = untilStopped();
        try {
          await explanations.show(
            data.file as string,
            data.line as number,
            data.endLine as number | undefined,
            data.explanation as string,
            data.title as string | undefined,
            data.startChar as number | undefined,
            data.endChar as number | undefined,
          );
        } catch (err) {
          if (!pausedTour) throw err;
          return { ok: false, error: String(err), pausedTour };
        }
        const highlights = data.highlights as
          | { line: number; endLine?: number; narration: string }[]
          | undefined;
        if (getConfig().voiceEnabled && isCurrent()) {
          if (highlights && highlights.length > 0) {
            (async () => {
              for (const hl of highlights) {
                if (!isCurrent()) return;
                await explanations.highlight(
                  data.file as string,
                  hl.line,
                  hl.endLine,
                );
                if (!isCurrent()) return;
                await speak(stripMarkdown(hl.narration), getConfig().voice);
              }
            })().catch(() => {});
          } else {
            speak(
              stripMarkdown(data.explanation as string),
              getConfig().voice,
            ).catch(() => {});
          }
        }
        return pausedTour ? { ok: true, pausedTour } : { ok: true };
      }

      case "/highlight":
        await explanations.highlight(
          data.file as string,
          data.line as number,
          data.endLine as number | undefined,
        );
        return { ok: true };

      case "/quiet": {
        const pausedTour = walkthrough.pause().ok === true;
        stopSpeaking(); // for an explanation
        return { ok: true, pausedTour };
      }

      case "/clear":
        walkthrough.dismissFinished();
        explanations.clear();
        return { ok: true };

      case "/walkthrough": {
        const steps = data.steps as WalkthroughStep[];
        // Steps render after this returns, too late to report a refused file.
        for (const step of steps) assertInWorkspace(step.file);
        return walkthrough.start(steps);
      }

      case "/walkthrough/navigate": {
        const action = data.action as string;
        if (action === "next") return walkthrough.next();
        if (action === "prev") return walkthrough.prev();
        if (action === "goto") return walkthrough.goto(data.step);
        if (action === "pause") return walkthrough.pause();
        if (action === "resume") return walkthrough.resume();
        if (action === "stop") {
          walkthrough.stop();
          return { ok: true, stopped: true };
        }
        return { ok: false, error: `Unknown walkthrough action: ${action}` };
      }

      case "/walkthrough/status":
        return walkthrough.status();

      case "/selection":
        return getSelection();

      case "/settings":
        updateConfig(data as Partial<typeof data>);
        return { ok: true, ...getConfig() };

      case "/ping":
        return { ok: true };

      default:
        throw new Error(`Unknown endpoint: ${url}`);
    }
  }

  const onRequest: http.RequestListener = async (req, res) => {
    if (req.method !== "POST" && req.method !== "GET") {
      res.writeHead(405);
      res.end();
      return;
    }

    const body = req.method === "POST" ? await readBody(req) : "";
    let data: Record<string, unknown> = {};
    try {
      if (body) data = JSON.parse(body);
    } catch {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Invalid JSON" }));
      return;
    }

    try {
      const result = await handleRequest(req.url || "", data);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(result));
    } catch (err) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: String(err) }));
    }
  };

  let socket: BridgeSocket | undefined;
  let closed = false;
  context.subscriptions.push({
    dispose: () => {
      closed = true;
      socket?.close();
    },
  });

  openBridgeSocket(onRequest)
    .then((opened) => {
      // The window can close before its socket is open.
      if (closed) {
        opened.close();
        return;
      }
      socket = opened;
      const linkFolders = () => opened.linkFolders(folders());
      const noteFocus = () => {
        if (vscode.window.state.focused) opened.markUsed();
      };
      // A window reopened in the background can claim the focus at first.
      const firstLook = setTimeout(noteFocus, 1_000);
      context.subscriptions.push(
        vscode.workspace.onDidChangeWorkspaceFolders(linkFolders),
        vscode.window.onDidChangeWindowState(noteFocus),
        { dispose: () => clearTimeout(firstLook) },
      );
      linkFolders();
      vscode.window.showInformationMessage(
        `Walkthrough bridge listening on ${opened.path}`,
      );
    })
    .catch((err: Error) => {
      vscode.window.showErrorMessage(
        `Walkthrough bridge failed to start: ${err.message}`,
      );
    });
}

export function deactivate() {
  walkthroughInstance?.stop();
  cleanupTts();
}

const MAX_BODY_SIZE = 1024 * 1024;

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (chunk: Buffer) => {
      data += chunk.toString();
      if (data.length > MAX_BODY_SIZE) {
        req.destroy();
        reject(new Error("Body too large"));
      }
    });
    req.on("end", () => resolve(data));
  });
}
