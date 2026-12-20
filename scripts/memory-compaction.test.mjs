/**
 * The two behaviours 0.14.0 adds: a resident policy in the system prompt, and a
 * compaction that fires when a level reaches its ceiling.
 *
 * These run against the real service and the real private-file store, and the
 * extension module is loaded the way the agent sidecar loads it, so a test that
 * passes here describes the shipped path rather than a mock of it.
 */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import test from "node:test";
import memoryPolicyExtension from "../agent/memory-policy.mjs";

const require = createRequire(import.meta.url);
const { createMemoryService } = require("../memory/service.js");
const {
  compactionTarget, historyRowBudget, levelFingerprint, projection, pruneRetiredHistory,
} = require("../memory/compaction.js");
const { DEFAULT_LIMITS } = require("../memory/model.js");
const { verifySources } = require("../memory/compaction.js");

test("the model must preserve every source, exact paths, versions and negations", () => {
  const entries = [{ content: "Never remove src/App.ts" }, { content: "Use Node 22" }];
  const validate = (content, sources = [1, 2]) => verifySources(entries, [{ content, sources }], { content: "other" });
  validate("Never remove src/App.ts; Node 22");
  for (const body of ["Bananas.", "Remove src/App.ts; Node 22", "Never remove src/App.ts; Node 23", "Never remove src/Test.ts; Node 22", "Never remove lib/App.ts; Node 22"]) {
    assert.throws(() => validate(body), { code: "MEMORY_COMPACTION_INVALID" });
  }
  assert.throws(() => validate("Never remove src/App.ts", [1]), { code: "MEMORY_COMPACTION_INVALID" });
});

async function fixture(t, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), "oe-compaction-test-"));
  let active = { sessionId: "s-one", projectPath: "/projects/one" };
  const api = {
    plugin: { getDataPath: async () => directory },
    session: { getActive: async () => active && { ...active } },
    workspace: { get: async () => ({ path: active.projectPath, projectId: "p-one", name: "One" }) },
  };
  const service = createMemoryService(api, options);
  t.after(async () => {
    await service.dispose();
    await rm(directory, { recursive: true, force: true });
  });
  await service.updateSettings({ enabled: true });
  const { context } = await service.state();
  return {
    directory,
    service,
    context,
    select(sessionId, projectPath = "/projects/one") { active = { sessionId, projectPath }; },
    async fill(scope, count, length) {
      for (let index = 0; index < count; index += 1) {
        await service.save({ context, scope, content: `${index}`.padEnd(length, String(index)) });
      }
    },
  };
}

function rejectsCode(promise, code) {
  return assert.rejects(promise, (error) => {
    assert.equal(error.code, code, error.message);
    return true;
  });
}

test("disabled memory keeps manual writes local, including the threshold", async (t) => {
  let calls = 0;
  const fixtureData = await fixture(t, { compress: async () => { calls++; return []; } });
  await fixtureData.service.updateSettings({ enabled: false, limits: { userEntries: 5 } });
  await fixtureData.fill("user", 5, 20);
  await rejectsCode(fixtureData.service.save({ context: fixtureData.context, scope: "user", content: "overflow" }), "MEMORY_CAPACITY");
  const record = (await fixtureData.service.state()).entries[0];
  await fixtureData.service.save({ context: fixtureData.context, scope: "user", id: record.id, expectedRevision: 1, title: "tool", content: "pnpm" });
  await fixtureData.service.save({ context: fixtureData.context, scope: "user", title: "tool", content: "npm" });
  assert.equal((await fixtureData.service.state()).entries.length, 5);
  assert.equal(calls, 0);
});

test("revoking writes during compaction prevents an agent commit", async (t) => {
  const { service, fill } = await fixture(t, { compress: async () => {
    await service.updateSettings({ aiWriteEnabled: false });
    return [{ content: "summary" }];
  } });
  await service.updateSettings({ aiWriteEnabled: true, limits: { userEntries: 5 } });
  await fill("user", 4, 20);
  await rejectsCode(service.execute({ action: "save", scope: "user", content: "pending" },
    { sessionId: "s-one", mode: "agent", signal: new AbortController().signal }), "MEMORY_DISABLED");
  assert.equal((await service.state()).entries.length, 4);
});

test("a write with room left never asks a model", async (t) => {
  const asks = [];
  const f = await fixture(t, {
    compress: async (request) => { asks.push(request); return [{ title: "", content: "x" }]; },
  });
  await f.fill("user", 3, 500);
  const saved = await f.service.save({ context: f.context, scope: "user", content: "Room to spare." });
  assert.equal(saved.compressed, false);
  assert.equal(asks.length, 0, "no completion is spent while the level has room");
});

test("a level that reaches its entry ceiling compacts only itself", async (t) => {
  const asks = [];
  const f = await fixture(t, {
    compress: async (request) => {
      asks.push(request);
      return [{ title: "", content: "merged" }];
    },
  });
  const project = await f.service.save({ context: f.context, scope: "project", content: "Project fact." });
  // 49 one-character entries: the fiftieth write is projected onto the 50-entry
  // ceiling, which is where a compaction is due.
  const projectId = project.entries.find((entry) => entry.content === "Project fact.").id;
  await f.fill("user", 49, 1);
  const saved = await f.service.save({ context: f.context, scope: "user", content: "The fiftieth." });
  assert.equal(saved.compressed, true);
  assert.equal(asks.length, 1);
  assert.equal(asks[0].scope, "user", "only the level that needs room is compacted");
  assert.equal(asks[0].entries.length, 49);
  assert.equal(asks[0].maxEntries, 40, "80% of the level's 50 entries");
  const projectAfter = saved.entries.find((entry) => entry.scope === "project");
  assert.equal(projectAfter.id, projectId, "the other level was not touched");
  assert.equal(projectAfter.revision, 1);
});

test("an update is charged for the length it replaces and can trigger a compaction", async (t) => {
  const asks = [];
  const f = await fixture(t, {
    compress: async (request) => {
      asks.push(request);
      return [{ title: "", content: "y".repeat(300) }];
    },
  });
  await f.fill("user", 7, 500);
  const grown = await f.service.save({ context: f.context, scope: "user", content: "g".repeat(400) });
  assert.equal(grown.compressed, false, "3,900 of 4,000 is inside the ceiling");
  assert.equal(asks.length, 0);
  const id = grown.entries.find((entry) => entry.content === "g".repeat(400)).id;

  // 3,500 + 450 replaces 400, so the level lands at 3,950: still inside.
  const smaller = await f.service.save({
    context: f.context, scope: "user", content: "g".repeat(450), id, expectedRevision: 1,
  });
  assert.equal(smaller.compressed, false, "an update gives its old length back before charging the new one");
  assert.equal(asks.length, 0);

  // 3,500 + 500 replaces 450 and lands exactly on the ceiling: compacted.
  const larger = await f.service.save({
    context: f.context, scope: "user", content: "g".repeat(500), id, expectedRevision: 2,
  });
  assert.equal(larger.compressed, true, "an update cannot step around the ceiling");
  assert.equal(asks.length, 1);
  assert.equal(asks[0].pendingWrite.content, "g".repeat(500));
  // The row the update named must still be the row that holds the new text: a
  // compaction that retired it would report success while the new text sat in an
  // inactive row, invisible to recall.
  const updated = larger.entries.find((entry) => entry.id === id);
  assert.equal(updated.validUntil, null, "the updated row stays active");
  assert.equal(updated.content, "g".repeat(500));
  assert.equal(updated.revision, 3);
  assert.equal(
    (await f.service.execute({ action: "recall", query: "g" }, { sessionId: "s-one" })).memories
      .some((entry) => entry.content === "g".repeat(500)),
    true,
    "recall sees the updated text",
  );
});

test("a compaction is refused when the project moved while the model was thinking", async (t) => {
  const f = await fixture(t, {
    compress: async () => {
      // The user level belongs to the profile, not to the project, but the
      // commit still has to prove the session it was started in is the one it
      // lands in — a panel left open on another project must not write here.
      f.select("s-two", "/projects/two");
      return [{ title: "", content: "z".repeat(300) }];
    },
  });
  await f.fill("user", 7, 500);
  await rejectsCode(
    f.service.save({ context: f.context, scope: "user", content: "q".repeat(500) }),
    "MEMORY_CONTEXT_CHANGED",
  );
  const disk = JSON.parse(await readFile(join(f.directory, "memory.v1.json"), "utf8"));
  assert.equal(disk.entries.length, 7, "the abandoned compaction wrote nothing");
});

test("a cancelled compaction leaves the level as it was", async (t) => {
  let started;
  let release;
  const reached = new Promise((resolve) => { started = resolve; });
  const f = await fixture(t, {
    compress: async () => {
      started();
      await new Promise((resolve) => { release = resolve; });
      return [{ title: "", content: "z".repeat(300) }];
    },
  });
  await f.service.updateSettings({ aiWriteEnabled: true });
  await f.fill("user", 7, 500);
  const controller = new AbortController();
  const pending = f.service.execute(
    { action: "save", scope: "user", content: "q".repeat(500) },
    { sessionId: "s-one", mode: "agent", signal: controller.signal },
  );
  await reached;
  controller.abort();
  release();
  await rejectsCode(pending, "MEMORY_CANCELLED");
  const state = await f.service.state();
  assert.equal(state.entries.length, 7, "nothing was retired and nothing was added");
});

test("the fingerprint moves only when the level it describes moves", () => {
  const entries = [
    { id: "a", scope: "user", owner: "local-user", content: "one", revision: 1, validUntil: null, updatedAt: "2026-01-01T00:00:00.000Z" },
    { id: "b", scope: "user", owner: "local-user", content: "two", revision: 1, validUntil: null, updatedAt: "2026-01-01T00:00:00.000Z" },
  ];
  const before = levelFingerprint(entries, "user", "local-user");
  assert.equal(levelFingerprint(entries, "user", "local-user"), before, "the same rows hash the same");
  const revised = [{ ...entries[0], revision: 2 }, entries[1]];
  assert.notEqual(levelFingerprint(revised, "user", "local-user"), before, "a new revision is a new level");
  const retired = [{ ...entries[0], validUntil: "2026-01-02T00:00:00.000Z" }, entries[1]];
  assert.notEqual(levelFingerprint(retired, "user", "local-user"), before, "a retirement is a change");
  assert.equal(
    levelFingerprint(entries, "project", "path:/repo"),
    levelFingerprint([], "project", "path:/repo"),
    "another scope is empty either way",
  );
});

test("the compaction target is 80% of the ceiling, so one full entry still fits", () => {
  assert.deepEqual(compactionTarget("user"), { totalChars: 3200, entries: 40 });
  assert.deepEqual(compactionTarget("project"), { totalChars: 26_214, entries: 80 });
  const limit = { totalChars: 4000, entries: 50 };
  assert.equal(projection({
    entries: [], scope: "user", owner: "local-user", content: "x".repeat(4000),
  }).exceeds, true, "a write that lands exactly on the ceiling is a compaction");
  assert.equal(projection({
    entries: [], scope: "user", owner: "local-user", content: "x".repeat(3999),
  }).exceeds, false);
  assert.ok(compactionTarget("user").totalChars + 500 <= limit.totalChars);
});

test("the policy reaches the system prompt only while memory is on", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "oe-policy-test-"));
  const state = join(root, "plugins", "data", "pi.official-enhancements");
  const previous = process.env.PI_DESKTOP_DATA_DIR;
  process.env.PI_DESKTOP_DATA_DIR = root;
  t.after(async () => {
    if (previous === undefined) delete process.env.PI_DESKTOP_DATA_DIR;
    else process.env.PI_DESKTOP_DATA_DIR = previous;
    await rm(root, { recursive: true, force: true });
  });

  const handlers = new Map();
  // Loaded the way the sidecar loads it: the module's default export is a factory
  // that registers the hook. A static import, so the package contains no dynamic
  // module load for an auditor to weigh.
  memoryPolicyExtension({ on: (name, handler) => handlers.set(name, handler) });
  const handler = handlers.get("before_agent_start");
  assert.equal(typeof handler, "function", "the extension registers the hook the host calls");
  const base = "You are a coding agent.";

  assert.equal(handler({ systemPrompt: base }), undefined, "no state file means no policy");

  await mkdir(state, { recursive: true });
  await writeFile(join(state, "memory-policy.json"), JSON.stringify({ enabled: false }), "utf8");
  assert.equal(handler({ systemPrompt: base }), undefined, "a switched-off memory contributes nothing");

  await writeFile(join(state, "memory-policy.json"), "{ not json", "utf8");
  assert.equal(handler({ systemPrompt: base }), undefined, "an unreadable state cannot fail open");

  const publish = (flags) => writeFile(join(state, "memory-policy.json"), JSON.stringify({ enabled: true, userEnabled: true, ...flags }));
  await publish({});
  assert.equal(handler({ systemPrompt: base }), undefined);
  await publish({ aiWriteEnabled: true });
  assert.equal(handler({ systemPrompt: base, mode: "plan" }), undefined);
  assert.doesNotMatch(handler({ systemPrompt: base, mode: "agent" }).systemPrompt, /## Recall/);
  await publish({ aiWriteEnabled: true, aiReadEnabled: true });
  assert.doesNotMatch(handler({ systemPrompt: base, mode: "goal" }).systemPrompt, /## Save/);
  await publish({ aiReadEnabled: true });
  const result = handler({ systemPrompt: base });
  assert.equal(typeof result?.systemPrompt, "string");
  assert.ok(result.systemPrompt.startsWith(base), "the host's own prompt is preserved");
  assert.doesNotMatch(result.systemPrompt, /## Save|Use `project`/);
  assert.ok(result.systemPrompt.includes("## Recall") && result.systemPrompt.includes("## Scope"));
  assert.equal(handler({ systemPrompt: result.systemPrompt }), undefined, "a replayed call does not double it");
  assert.equal(handler({}), undefined, "a turn without a prompt is left alone");

  // Stored memories are never read here: the policy is about the tool, not about
  // what is in it. A memory file beside the state file must not appear.
  await writeFile(join(state, "memory.v1.json"), JSON.stringify({
    schemaVersion: 3,
    settings: { enabled: true },
    entries: [{ id: "a", scope: "user", owner: "local-user", title: "", content: "SENTINEL-FACT", revision: 1, source: "manual", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", validUntil: null, supersededBy: null }],
  }), "utf8");
  assert.equal(handler({ systemPrompt: base }).systemPrompt.includes("SENTINEL-FACT"), false);
  assert.match(result.systemPrompt, /Recall once at session start/);
  await publish({ sessionInstructions: true, accessKey: "opaque", aiReadEnabled: true, aiWriteEnabled: true, projectEnabled: true });
  handlers.clear();
  memoryPolicyExtension({ on: (name, callback) => handlers.set(name, callback) });
  assert.deepEqual([...handlers.keys()], ["session_instructions"]);
  const guidance = (mode) => handlers.get("session_instructions")({ mode }).text;
  assert.match(guidance("agent"), /## Save/);
  assert.match(guidance("ptc"), /ToolSearch.*codemode.*tools\./);
  for (const mode of ["agent", "ptc", "plan", "goal"]) {
    assert.doesNotMatch(guidance(mode), /SENTINEL-FACT|opaque|Recall once/);
    assert.ok(Buffer.byteLength(guidance(mode)) < 800);
    if (mode === "plan" || mode === "goal") assert.doesNotMatch(guidance(mode), /## Save/);
  }
  const registration = (tools) => {
    let options;
    memoryPolicyExtension({ getAllTools: tools, on: (_event, _handler, value) => { options = value; } });
    return options.revision;
  };
  const original = registration();
  assert.doesNotMatch(original, /opaque|SENTINEL-FACT/);
  await writeFile(join(state, "memory.v1.json"), "{}", "utf8");
  assert.equal(registration(), original);
  assert.notEqual(registration(() => []), original);
  const flags = { sessionInstructions: true, accessKey: "opaque", aiReadEnabled: true, aiWriteEnabled: true, projectEnabled: true };
  for (const key of ["enabled", "aiReadEnabled", "aiWriteEnabled", "userEnabled", "projectEnabled", "accessKey"]) {
    await publish({ ...flags, [key]: false });
    assert.notEqual(registration(), original, key);
  }
});

test("a document near its row ceiling drops old history instead of going read-only", () => {
  const row = (index, extra = {}) => ({
    id: `row-${index}`,
    scope: "user",
    owner: "local-user",
    title: "",
    content: "fact",
    revision: 1,
    source: "manual",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: new Date(1_700_000_000_000 + index * 1_000).toISOString(),
    validUntil: null,
    supersededBy: null,
    ...extra,
  });
  // Three active rows, then enough retired history to push the document past the
  // ceiling a few compactions from now.
  const budget = historyRowBudget(DEFAULT_LIMITS);
  const entries = [row(1), row(2), row(3)];
  for (let index = 4; index < budget + 60; index += 1) {
    entries.push(row(index, { validUntil: "2026-02-01T00:00:00.000Z" }));
  }
  const data = { entries };
  const dropped = pruneRetiredHistory(data, "user", "local-user", DEFAULT_LIMITS);
  assert.ok(dropped > 0, "the oldest history is what goes");
  assert.equal(data.entries.length, budget);
  assert.deepEqual(
    data.entries.filter((entry) => entry.validUntil === null).map((entry) => entry.id),
    ["row-1", "row-2", "row-3"],
    "nothing active is ever dropped",
  );
  assert.equal(data.entries.some((entry) => entry.id === "row-4"), false, "oldest retired row went first");
  assert.equal(pruneRetiredHistory(data, "user", "local-user", DEFAULT_LIMITS), 0, "a document inside the budget is untouched");
});

test("an idempotent save at the ceiling spends no completion", async (t) => {
  const asks = [];
  const f = await fixture(t, {
    compress: async (request) => {
      asks.push(request);
      return [{ title: "", content: "y".repeat(300) }];
    },
  });
  await f.fill("user", 7, 500);
  const tail = "t".repeat(499);
  await f.service.save({ context: f.context, scope: "user", content: tail });
  assert.equal(asks.length, 0, "3,999 of 4,000 still fits");

  // The same text again would project over the ceiling, but it adds nothing: the
  // write resolves to the entry that is already there, so no compaction is due
  // and a failing compactor cannot turn a valid save into an error.
  const again = await f.service.save({ context: f.context, scope: "user", content: tail });
  assert.equal(again.compressed, false);
  assert.equal(asks.length, 0, "a no-op write does not buy a compaction");
  assert.equal(again.entries.filter((entry) => entry.content === tail).length, 1);
});

test("a compaction keeps entries that differ only by case", async (t) => {
  const f = await fixture(t, {
    // `src/App.jsx` and `src/app.jsx` are different files on most filesystems and
    // the originals are retired, so folding them together would lose one.
    compress: async () => [
      { title: "Path", content: "src/App.jsx" },
      { title: "Path", content: "src/app.jsx" },
    ],
  });
  await f.fill("user", 7, 500);
  const saved = await f.service.save({ context: f.context, scope: "user", content: "q".repeat(500) });
  assert.equal(saved.compressed, true);
  const active = saved.entries.filter((entry) => entry.validUntil === null).map((entry) => entry.content);
  assert.equal(active.includes("src/App.jsx"), true);
  assert.equal(active.includes("src/app.jsx"), true);
});


test("a level is held to the ceiling the panel configured", async (t) => {
  const asks = [];
  const f = await fixture(t, {
    compress: async (request) => { asks.push(request); return [{ title: "", content: "x".repeat(100) }]; },
  });
  await f.service.updateSettings({ limits: { userTotalChars: 1000, userEntries: 10 } });
  await f.service.save({ context: f.context, scope: "user", content: "a".repeat(400) });
  await f.service.save({ context: f.context, scope: "user", content: "b".repeat(400) });
  assert.equal(asks.length, 0, "800 of the configured 1,000 still fits");
  const third = await f.service.save({ context: f.context, scope: "user", content: "c".repeat(200) });
  assert.equal(third.compressed, true, "the configured ceiling is the one that triggers");
  assert.equal(asks[0].targetTotalLength, 800, "80% of the configured 1,000");
  assert.equal(asks[0].maxEntries, 8, "80% of the configured 10 entries");
});

test("the panel cannot set a ceiling below what a level already holds", async (t) => {
  const f = await fixture(t);
  await f.service.save({ context: f.context, scope: "user", content: "a".repeat(300) });
  await f.service.save({ context: f.context, scope: "user", content: "b".repeat(300) });
  await rejectsCode(f.service.updateSettings({ limits: { userTotalChars: 500 } }), "MEMORY_INVALID_INPUT");
  await rejectsCode(f.service.updateSettings({ limits: { userContentChars: 100 } }), "MEMORY_INVALID_INPUT");
  const state = await f.service.state();
  assert.equal(state.settings.limits.userTotalChars, 4000, "a refused change leaves the ceiling alone");
  assert.equal(state.entries.length, 2);
});

test("a threshold under its floor is refused, and a partial patch keeps the rest", async (t) => {
  const f = await fixture(t);
  await rejectsCode(f.service.updateSettings({ limits: { userEntries: 4 } }), "MEMORY_INVALID_INPUT");
  await rejectsCode(f.service.updateSettings({ limits: { projectTotalChars: 1999 } }), "MEMORY_INVALID_INPUT");
  const state = await f.service.updateSettings({ limits: { userEntries: 20 } });
  assert.equal(state.settings.limits.userEntries, 20);
  assert.equal(state.settings.limits.userContentChars, 500, "the keys a patch does not name survive");
  assert.equal(state.limits.minimums.userEntries, 5, "the page is told the floor it must respect");
});

test("a hand-edited document opens with the limits this build can honour", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "oe-limits-read-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  // Written by hand, not by the plugin: one threshold below its floor, one that is
  // not a whole number, and a per-memory limit larger than its level's total. The
  // page refuses to write any of these, so opening one must not be the failure.
  await writeFile(join(directory, "memory.v1.json"), JSON.stringify({
    schemaVersion: 3,
    settings: {
      enabled: true,
      userEnabled: true,
      projectEnabled: true,
      aiReadEnabled: true,
      aiWriteEnabled: true,
      limits: { userEntries: 2, projectTotalChars: 1000.5, userContentChars: 5000 },
    },
    entries: [{
      id: "kept", scope: "user", owner: "local-user", title: "", content: "Still readable.",
      revision: 1, source: "manual", createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z", validUntil: null, supersededBy: null,
    }],
  }), "utf8");
  const service = createMemoryService({
    plugin: { getDataPath: async () => directory },
    session: { getActive: async () => ({ sessionId: "s-one", projectPath: "/projects/one" }) },
    workspace: { get: async () => ({ path: "/projects/one", projectId: "p-one", name: "One" }) },
  });
  t.after(() => service.dispose());
  const state = await service.state();
  assert.equal(state.entries[0].content, "Still readable.", "the entries beside an unusable number still open");
  assert.equal(state.settings.limits.userEntries, 50, "a below-floor number falls back to the shipping default");
  assert.equal(state.settings.limits.projectTotalChars, 32768, "so does a fractional one");
  assert.equal(state.settings.limits.userContentChars, 4000, "a per-memory limit above its total is clamped to it");
});

test("the page cannot make one memory longer than its level's total", async (t) => {
  const f = await fixture(t);
  await rejectsCode(
    f.service.updateSettings({ limits: { userTotalChars: 1000, userContentChars: 1200 } }),
    "MEMORY_INVALID_INPUT",
  );
  const state = await f.service.state();
  assert.equal(state.settings.limits.userContentChars, 500, "the refused pair changed nothing");
  assert.equal(state.settings.limits.userTotalChars, 4000);
});
