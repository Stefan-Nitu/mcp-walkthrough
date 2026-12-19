import { describe, expect, test } from "bun:test";
import { isInWorkspace } from "../vscode-extension/src/workspace-scope";

describe("isInWorkspace", () => {
  const folders = ["/work/app", "/work/docs"];

  test("accepts a file in the first folder", () => {
    expect(isInWorkspace("/work/app/src/index.ts", folders)).toBe(true);
  });

  test("accepts a file in any other folder", () => {
    expect(isInWorkspace("/work/docs/guide.md", folders)).toBe(true);
  });

  test("rejects a file outside every folder", () => {
    expect(isInWorkspace("/work/secrets.txt", folders)).toBe(false);
  });

  test("rejects a path that climbs out of a folder", () => {
    expect(isInWorkspace("/work/app/../secrets.txt", folders)).toBe(false);
  });

  test("rejects a sibling folder whose name starts the same", () => {
    expect(isInWorkspace("/work/app-old/index.ts", folders)).toBe(false);
  });
});
