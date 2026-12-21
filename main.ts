// Harbor Momentum Capital - sandbox entrypoint for predicted-crypto-race-02.
//
// The make.fun sandbox is offline and carries no secrets, so this file has
// exactly one job: hand the bind receipt (PREDICTED.json, committed at the
// repository root) to the grader by copying it into the output directory.
// The live trading bot in node/bot.mjs runs on our own machine instead.

import { chmodSync, copyFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const sourceDir = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const receiptName = 'PREDICTED.json';

function main(): void {
  const sourcePath = join(sourceDir, receiptName);
  const outputPath = join(outputDir, receiptName);

  // Fail loudly before copying if the committed receipt is not valid JSON;
  // a malformed bind file should never reach the grader silently.
  const raw = readFileSync(sourcePath, 'utf8');
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== 'object' || parsed === null) {
    throw new Error(`${receiptName} must contain a JSON object`);
  }

  mkdirSync(outputDir, { recursive: true });
  copyFileSync(sourcePath, outputPath);
  // The grader collects outputs as a different user, so the copy must be
  // world-readable (0644) regardless of the umask this process started with.
  chmodSync(outputPath, 0o644);
  console.log(`${receiptName} copied to ${outputPath} (${raw.length} bytes)`);
}

try {
  main();
} catch (err) {
  console.error(`entrypoint failed: ${(err as Error).message}`);
  process.exit(1);
}
