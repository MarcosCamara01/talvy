#!/usr/bin/env node
/**
 * Lightweight pre-push guard. Blocks pushing tracked .env files or secrets
 * detected by gitleaks in outgoing commits.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const ZERO_SHA = "0000000000000000000000000000000000000000";
const TRACKED_ENV_FILE = /(?:^|\/)\.env(?:\.(?!example$|sample$)[^/]+)?$/;

function hasGitleaks() {
  try {
    execFileSync("gitleaks", ["version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function checkTrackedEnvFiles() {
  const tracked = execFileSync("git", ["ls-files"], { encoding: "utf8" })
    .split("\n")
    .filter(Boolean);
  const bad = tracked.filter((file) => TRACKED_ENV_FILE.test(file));
  if (bad.length > 0) {
    console.error(`pre-push blocked: tracked .env file(s) found:\n  ${bad.join("\n  ")}`);
    process.exit(1);
  }
}

function parseOutgoingRanges() {
  const stdin = readFileSync(0, "utf8").trim();
  if (!stdin) return [];
  const ranges = [];
  for (const line of stdin.split("\n")) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 4) continue;
    const [, localSha, , remoteSha] = parts;
    if (localSha === ZERO_SHA) continue;
    if (remoteSha === ZERO_SHA) {
      ranges.push(`${localSha} --not --remotes`);
    } else {
      ranges.push(`${remoteSha}..${localSha}`);
    }
  }
  return ranges;
}

checkTrackedEnvFiles();

if (!hasGitleaks()) {
  console.warn("pre-push warning: gitleaks not installed locally; CI will still scan.");
  process.exit(0);
}

const ranges = parseOutgoingRanges();
for (const range of ranges) {
  execFileSync("gitleaks", ["git", "--redact", `--log-opts=${range}`, "."], {
    stdio: "inherit",
  });
}
