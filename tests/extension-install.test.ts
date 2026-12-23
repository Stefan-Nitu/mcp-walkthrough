import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _ensureInstalledIn } from "../src/bridge";
import manifest from "../vscode-extension/package.json";

const CURRENT_ID = `${manifest.publisher}.${manifest.name}`;
const OLD_ID = "undefined_publisher.walkthrough-bridge";

describe("installing the extension into an editor", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "walkthrough-install-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  // Stands in for an editor's command line: reports the given extensions and
  // records every change it is asked to make.
  function makeEditor(installed: string[], { installFails = false } = {}) {
    const cli = join(dir, "code");
    const log = join(dir, "changes.log");
    writeFileSync(
      cli,
      `#!/bin/sh
if [ "$1" = "--list-extensions" ]; then
  printf '%s\\n' ${installed.join(" ")}
  exit 0
fi
echo "$1 $(basename "$2")" >> "${log}"
[ "$1" = "--install-extension" ] && exit ${installFails ? 1 : 0}
exit 0
`,
    );
    chmodSync(cli, 0o755);
    const changes = () =>
      existsSync(log) ? readFileSync(log, "utf-8").trim().split("\n") : [];
    return { cli, changes };
  }

  test("installs it when the editor doesn't have it", async () => {
    // Arrange
    const { cli, changes } = makeEditor(["some.other-extension"]);

    // Act
    await _ensureInstalledIn(cli);

    // Assert
    expect(changes()).toEqual(["--install-extension walkthrough-bridge.vsix"]);
  });

  test("changes nothing when the editor already has it", async () => {
    // Arrange
    const { cli, changes } = makeEditor([CURRENT_ID]);

    // Act
    await _ensureInstalledIn(cli);

    // Assert
    expect(changes()).toEqual([]);
  });

  test("replaces a copy from before the extension had a publisher", async () => {
    // Arrange
    const { cli, changes } = makeEditor([OLD_ID]);

    // Act
    await _ensureInstalledIn(cli);

    // Assert
    expect(changes()).toEqual([
      "--install-extension walkthrough-bridge.vsix",
      `--uninstall-extension ${OLD_ID}`,
    ]);
  });

  test("removes an old copy left next to the current one", async () => {
    // Arrange
    const { cli, changes } = makeEditor([CURRENT_ID, OLD_ID]);

    // Act
    await _ensureInstalledIn(cli);

    // Assert
    expect(changes()).toEqual([`--uninstall-extension ${OLD_ID}`]);
  });

  test("keeps the old copy when the new one can't be installed", async () => {
    // Arrange
    const { cli, changes } = makeEditor([OLD_ID], { installFails: true });

    // Act
    await _ensureInstalledIn(cli);

    // Assert
    expect(changes()).toEqual(["--install-extension walkthrough-bridge.vsix"]);
  });
});
