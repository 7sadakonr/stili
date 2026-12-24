import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { childEnv } from "../src/shell";
import { saveConfig } from "../src/store";

test("claudeConfigDir in config.json overrides the inherited CLAUDE_CONFIG_DIR", () => {
  const saved = { home: process.env.STILI_HOME, dir: process.env.CLAUDE_CONFIG_DIR };
  process.env.STILI_HOME = mkdtempSync(join(tmpdir(), "stili-cfg-"));
  process.env.CLAUDE_CONFIG_DIR = "/inherited";
  try {
    expect(childEnv().CLAUDE_CONFIG_DIR).toBe("/inherited");
    saveConfig({ claudeConfigDir: "~/.claude-2" });
    expect(childEnv().CLAUDE_CONFIG_DIR).toBe(join(homedir(), ".claude-2"));
  } finally {
    for (const [k, v] of [["STILI_HOME", saved.home], ["CLAUDE_CONFIG_DIR", saved.dir]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

