import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";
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
import { cleanupTts, speak, stopSpeaking } from "../vscode-extension/src/tts";

// Once built, the extension has its own copy of the voice package.
const { MsEdgeTTS } = await import(
  Bun.resolveSync(
    "msedge-tts",
    join(import.meta.dir, "../vscode-extension/src"),
  )
);

const VOICE = "en-US-MichelleNeural";

describe("narration", () => {
  const originalPath = process.env.PATH;
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "walkthrough-narration-"));
    const log = join(dir, "heard.log");
    // Stand in for the audio players and for the built-in voices.
    const programs = {
      afplay: `cat "$1"`,
      mpg123: `cat "$2"`,
      say: `printf 'fallback voice: %s' "$1"`,
      espeak: `printf 'fallback voice: %s' "$1"`,
    };
    for (const [name, command] of Object.entries(programs)) {
      writeFileSync(
        join(dir, name),
        `#!/bin/sh\n{ ${command}; echo; } >> "${log}"\n`,
      );
      chmodSync(join(dir, name), 0o755);
    }
    process.env.PATH = `${dir}:${originalPath}`;
  });

  afterEach(() => {
    mock.restore();
    cleanupTts();
    process.env.PATH = originalPath;
    rmSync(dir, { recursive: true, force: true });
  });

  function heard(): string[] {
    const log = join(dir, "heard.log");
    return existsSync(log) ? readFileSync(log, "utf-8").trim().split("\n") : [];
  }

  // Like the real service, it writes every clip to audio.mp3 in the folder it
  // is given, and drops the connection when the text isn't valid XML.
  function makeVoiceService({ respondAtOnce = true } = {}) {
    const waiting: (() => void)[] = [];
    spyOn(MsEdgeTTS.prototype, "setMetadata").mockResolvedValue(undefined);
    spyOn(MsEdgeTTS.prototype, "toFile").mockImplementation(
      (folder: string, xml: string) =>
        new Promise((resolve, reject) => {
          if (/<|&(?!amp;|lt;)/.test(xml)) return reject(new Error("closed"));
          const spoken = xml.replaceAll("&lt;", "<").replaceAll("&amp;", "&");
          const audioFilePath = join(folder, "audio.mp3");
          const respond = () => {
            writeFileSync(audioFilePath, spoken);
            resolve({ audioFilePath });
          };
          if (respondAtOnce) respond();
          else waiting.push(respond);
        }),
    );
    return {
      waiting,
      async requests(count: number) {
        while (waiting.length < count) await Bun.sleep(1);
      },
    };
  }

  test("reads code aloud in the chosen voice, not the fallback", async () => {
    // Arrange
    makeVoiceService();

    // Act
    await speak("Both a && b must hold, for a Map<string, number>.", VOICE);

    // Assert
    expect(heard()).toEqual([
      "Both a && b must hold, for a Map<string, number>.",
    ]);
  });

  test("keeps the chosen voice after its temp folder is cleared", async () => {
    // Arrange
    makeVoiceService();
    await speak("First line.", VOICE);
    cleanupTts();

    // Act
    await speak("Second line.", VOICE);

    // Assert
    expect(heard()).toEqual(["First line.", "Second line."]);
  });

  test("plays only the new line when the last one was still being made", async () => {
    // Arrange
    const service = makeVoiceService({ respondAtOnce: false });
    const first = speak("First line.", VOICE);
    await service.requests(1);

    // Act
    stopSpeaking();
    const second = speak("Second line.", VOICE);
    await service.requests(2);
    service.waiting[1]?.();
    service.waiting[0]?.();
    await Promise.all([first, second]);

    // Assert
    expect(heard()).toEqual(["Second line."]);
  });
});
