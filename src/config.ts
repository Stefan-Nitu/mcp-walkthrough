import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { logger } from "./utils/logger.js";

const CONFIG_DIR = join(homedir(), ".walkthrough");
const CONFIG_PATH = join(CONFIG_DIR, "config.json");

export interface WalkthroughConfig {
  voice: string;
  voiceEnabled: boolean;
  showBubbles: boolean;
  autoplay: boolean;
  autoplayDelay: number;
}

const DEFAULTS: WalkthroughConfig = {
  voice: "en-US-MichelleNeural",
  voiceEnabled: true,
  showBubbles: true,
  autoplay: true,
  autoplayDelay: 0,
};

// Read every time, because editor windows and other sessions change it too.
export function getConfig(): WalkthroughConfig {
  try {
    if (existsSync(CONFIG_PATH)) {
      const parsed = JSON.parse(readFileSync(CONFIG_PATH, "utf-8"));
      if (typeof parsed?.voice === "string") {
        return { ...DEFAULTS, ...parsed };
      }
    }
  } catch (err) {
    logger.warn({ err }, "Failed to load walkthrough config");
  }
  return { ...DEFAULTS };
}

function save(cfg: WalkthroughConfig): void {
  try {
    mkdirSync(CONFIG_DIR, { recursive: true });
    // Another process must never read a half-written file.
    const draft = `${CONFIG_PATH}.${process.pid}`;
    writeFileSync(draft, JSON.stringify(cfg, null, 2));
    renameSync(draft, CONFIG_PATH);
  } catch (err) {
    logger.warn({ err }, "Failed to save walkthrough config");
  }
}

export function updateConfig(opts: Partial<WalkthroughConfig>): void {
  const config = getConfig();
  if (opts.voice !== undefined) config.voice = opts.voice;
  if (opts.voiceEnabled !== undefined) config.voiceEnabled = opts.voiceEnabled;
  if (opts.showBubbles !== undefined) config.showBubbles = opts.showBubbles;
  if (opts.autoplay !== undefined) config.autoplay = opts.autoplay;
  if (opts.autoplayDelay !== undefined)
    config.autoplayDelay = opts.autoplayDelay;
  save(config);
}
