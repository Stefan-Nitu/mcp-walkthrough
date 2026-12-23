#!/usr/bin/env node

import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadSkills } from "@modelcontextprotocol/server/ext/skills/node";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { checkBridge, ensureExtensionInstalled } from "./bridge.js";
import { createServer } from "./server.js";
import { cleanupTts, stopSpeaking } from "./tts.js";
import { flushLogs, logger } from "./utils/logger.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

async function main() {
  const skills = await loadSkills(join(__dirname, "../skills"));
  const handle = serveStdio(() => createServer(skills));

  let cleanupStarted = false;

  const cleanup = async () => {
    if (cleanupStarted) return;
    cleanupStarted = true;

    stopSpeaking();
    cleanupTts();
    logger.info("Shutting down...");
    flushLogs();

    const timeoutId = setTimeout(() => {
      logger.error("Cleanup timeout - forcing exit after 5 seconds");
      flushLogs();
      process.exit(1);
    }, 5000);

    try {
      await handle.close();
      clearTimeout(timeoutId);
      logger.info("Cleanup completed");
      process.exit(0);
    } catch (error) {
      clearTimeout(timeoutId);
      logger.error({ err: error }, "Error during cleanup");
      flushLogs();
      process.exit(1);
    }
  };

  process.once("SIGINT", cleanup);
  process.once("SIGTERM", cleanup);

  process.stdin.once("end", cleanup);
  process.stdin.once("close", cleanup);

  logger.info("mcp-walkthrough server started");

  // These can take several seconds, so they don't hold up the first reply: Claude
  // Code waits about 3 seconds for it, then uses an older protocol without skills.
  await ensureExtensionInstalled();
  await checkBridge();
}

main().catch((error) => {
  logger.error({ err: error }, "Fatal error");
  flushLogs();
  process.exit(1);
});
