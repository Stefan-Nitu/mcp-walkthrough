import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

const POSTINSTALL = join(import.meta.dir, "..", "scripts", "postinstall.cjs");
const NODE_BIN = execSync("which node", { encoding: "utf-8" }).trim();
const WHICH_BIN = execSync("which which", { encoding: "utf-8" }).trim();

describe("postinstall integration", () => {
  const tmpDir = `/tmp/postinstall-test-${process.pid}`;
  const fakeBinDir = join(tmpDir, "bin");
  const logFile = join(tmpDir, "calls.log");
  const skipAppScan = join(tmpDir, "skip-app-scan.cjs");

  const vsixPath = join(
    import.meta.dir,
    "..",
    "vscode-extension",
    "walkthrough-bridge.vsix",
  );
  let vsixExisted: boolean;

  function addFakeCode({ installFails = false } = {}) {
    const exitCode = installFails ? 1 : 0;
    const fakeCode = `#!/bin/sh\necho "$@" >> "${logFile}"\nexit ${exitCode}`;
    writeFileSync(join(fakeBinDir, "code"), fakeCode);
    chmodSync(join(fakeBinDir, "code"), 0o755);
  }

  // The script also looks for editors in each platform's app folders, so without
  // this a test run would install the extension into the developer's own editor.
  function runPostinstall(script = POSTINSTALL) {
    execSync(`"${NODE_BIN}" --require "${skipAppScan}" "${script}"`, {
      encoding: "utf-8",
      env: { ...process.env, PATH: fakeBinDir },
    });
  }

  beforeEach(() => {
    mkdirSync(fakeBinDir, { recursive: true });
    symlinkSync(WHICH_BIN, join(fakeBinDir, "which"));
    writeFileSync(
      skipAppScan,
      'Object.defineProperty(process, "platform", { value: "none" });',
    );

    // Ensure VSIX exists so postinstall doesn't exit early
    vsixExisted = existsSync(vsixPath);
    if (!vsixExisted) {
      mkdirSync(dirname(vsixPath), { recursive: true });
      writeFileSync(vsixPath, "");
    }
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
    if (!vsixExisted) rmSync(vsixPath, { force: true });
  });

  test("calls CLI with --install-extension and --force when found in PATH", () => {
    // Arrange
    addFakeCode();

    // Act
    runPostinstall();

    // Assert
    const log = readFileSync(logFile, "utf-8").trim();
    expect(log).toContain("--install-extension");
    expect(log).toContain("walkthrough-bridge.vsix");
    expect(log).toContain("--force");
  });

  test("then removes the copy from before the extension had a publisher", () => {
    // Arrange
    addFakeCode();

    // Act
    runPostinstall();

    // Assert
    const calls = readFileSync(logFile, "utf-8").trim().split("\n");
    expect(calls).toHaveLength(2);
    expect(calls[0]).toContain("--install-extension");
    expect(calls[1]).toBe(
      "--uninstall-extension undefined_publisher.walkthrough-bridge",
    );
  });

  test("keeps the old copy when the new one can't be installed", () => {
    // Arrange
    addFakeCode({ installFails: true });

    // Act
    runPostinstall();

    // Assert
    expect(readFileSync(logFile, "utf-8")).not.toContain(
      "--uninstall-extension",
    );
  });

  test("exits 0 and skips CLI when vsix is missing", () => {
    // Arrange
    addFakeCode();
    const isolatedDir = join(tmpDir, "scripts");
    mkdirSync(isolatedDir, { recursive: true });
    writeFileSync(
      join(isolatedDir, "postinstall.cjs"),
      readFileSync(POSTINSTALL, "utf-8"),
    );

    // Act
    runPostinstall(join(isolatedDir, "postinstall.cjs"));

    // Assert
    expect(existsSync(logFile)).toBe(false);
  });

  test("exits 0 when no CLI is available", () => {
    // Act + Assert — no throw means exit code 0
    runPostinstall();
  });
});
