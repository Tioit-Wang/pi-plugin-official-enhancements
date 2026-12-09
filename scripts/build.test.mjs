/** The committed HTML must preserve the bundled JavaScript literally. */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { Script } from "node:vm";
import { createRequire } from "node:module";
import test from "node:test";

const require = createRequire(import.meta.url);
const prompts = require("../memory/prompts.js");
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
test("the built settings HTML contains executable JavaScript without replacement-token corruption", { timeout: 60_000 }, async () => {
  await promisify(execFile)(process.execPath, [join(root, "build.mjs")], { cwd: root, timeout: 50_000 });
  const html = await readFile(join(root, "views/index.html"), "utf8");
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  assert.equal(scripts.length, 1);
  assert.doesNotThrow(() => new Script(scripts[0][1]));
  assert.ok(!html.includes("<!--VIEW_SCRIPT-->"));
  assert.ok(!html.includes("<!--VIEW_STYLE-->"));
});

test("the built skill carries the shipped guidance as its catalog line", { timeout: 60_000 }, async () => {
  await promisify(execFile)(process.execPath, [join(root, "build.mjs")], { cwd: root, timeout: 50_000 });
  const skill = await readFile(join(root, "skills/memory.md"), "utf8");
  const match = /^---\nname: (.+)\ndescription: (.+)\n---\n\n([\s\S]+)$/.exec(skill);
  assert.ok(match, "the skill has name/description front matter and a body");
  assert.equal(match[1], "Memory");
  assert.equal(match[2], prompts.MEMORY_SKILL_DESCRIPTION);
  assert.ok(match[2].length <= 240, "the host caps a skill description at 240 characters");
  assert.ok(match[3].includes(prompts.MEMORY_GUIDANCE), "the body carries the full guidance");
});
