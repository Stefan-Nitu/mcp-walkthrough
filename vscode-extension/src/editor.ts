import * as vscode from "vscode";
import { isInWorkspace } from "./workspace-scope";

type Result = Record<string, unknown>;

export function assertInWorkspace(filePath: string): void {
  const folders = vscode.workspace.workspaceFolders ?? [];
  if (folders.length === 0) return;
  const paths = folders.map((folder) => folder.uri.fsPath);
  if (!isInWorkspace(filePath, paths)) {
    throw new Error(`File path outside workspace: ${filePath}`);
  }
}

let newestRequest = 0;

// When a newer file is asked for while one is still opening, only the newer one
// is shown, and the older request resolves null.
export async function openFileAtLine(
  filePath: string,
  line: number,
  endLine?: number,
  startChar?: number,
  endChar?: number,
  revealType: vscode.TextEditorRevealType = vscode.TextEditorRevealType.AtTop,
): Promise<vscode.TextEditor | null> {
  assertInWorkspace(filePath);
  const request = ++newestRequest;

  const uri = vscode.Uri.file(filePath);
  const doc = await vscode.workspace.openTextDocument(uri);
  if (request !== newestRequest) return null;
  // Never take the keyboard, not even briefly, such as to reveal the file in the
  // Explorer: what the user is typing would act on the file, or even delete it.
  const editor = await vscode.window.showTextDocument(doc, {
    preview: false,
    preserveFocus: true,
  });
  if (request !== newestRequest) return null;

  const startLine = Math.max(0, line - 1);
  const end = endLine ? Math.max(0, endLine - 1) : startLine;
  const colStart = startChar ?? 0;
  const colEnd = endChar ?? doc.lineAt(end).text.length;

  const range = new vscode.Range(startLine, colStart, end, colEnd);
  editor.selection = new vscode.Selection(range.start, range.end);
  editor.revealRange(new vscode.Range(startLine, 0, startLine, 0), revealType);
  return editor;
}

export function getSelection(): Result {
  const editor = vscode.window.activeTextEditor;
  if (!editor || editor.selection.isEmpty) {
    return { ok: false, error: "No selection" };
  }

  const sel = editor.selection;
  const text = editor.document.getText(sel);

  return {
    ok: true,
    file: editor.document.uri.fsPath,
    line: sel.start.line + 1,
    endLine: sel.end.line + 1,
    text,
  };
}
