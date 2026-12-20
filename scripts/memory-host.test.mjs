/** Public plugin entry points with a host-edge fake and real private storage. */
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const require = createRequire(import.meta.url);
const manifest = require("../manifest.json");

test("automatic context is isolated by invoking session and rotates only on access changes", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pi-memory-context-"));
  const previousPi = globalThis.pi;
  const keys = [];
  let tool;
  let denied = false;
  globalThis.pi = {
    plugin: { getDataPath: async () => directory, getSettings: async () => ({}) },
    session: {
      get: async ({ sessionId }) => ({ sessionId, projectPath: `/${sessionId}` }),
      getActive: async () => ({ sessionId: "selected", projectPath: "/selected" }),
    },
    workspace: { get: async () => null },
    agent: {
      registerTool: async (descriptor) => { tool = descriptor; },
      unregisterTool: async () => { tool = null; },
      setSessionContext: async (key) => {
        if (denied) throw Object.assign(new Error("Denied"), { code: "PERMISSION_DENIED" });
        keys.push(key);
      },
    },
  };
  delete require.cache[require.resolve("../main.js")];
  const plugin = require("../main.js");
  t.after(async () => {
    await plugin.onUnload();
    globalThis.pi = previousPi;
    delete require.cache[require.resolve("../main.js")];
    await rm(directory, { recursive: true, force: true });
  });
  const settings = async (partial) => assert.equal((await plugin.onPanelInvoke("memory.settings", { partial })).ok, true);
  const policy = async () => JSON.parse(await readFile(join(directory, "memory-policy.json"), "utf8"));
  const ctx = { sessionId: "background", mode: "agent", signal: new AbortController().signal };
  const read = (sessionId = ctx.sessionId) => plugin.onSessionContext({ sessionId }, ctx);
  await plugin.onLoad();
  assert.equal(keys.at(-1), null);
  assert.equal(await read(), undefined);
  await settings({ enabled: true, aiWriteEnabled: true });
  const firstKey = keys.at(-1);
  assert.ok(firstKey);
  assert.deepEqual(await read(), { text: "" });
  await tool.execute({ action: "save", scope: "user", content: "Prefer pnpm" }, ctx);
  await tool.execute({ action: "save", scope: "project", content: "Private background fact" }, ctx);
  assert.match((await read()).text, /Prefer pnpm[\s\S]*Private background fact/);
  assert.doesNotMatch((await read("selected")).text, /Private background fact/);
  await settings({ aiWriteEnabled: false });
  assert.equal(keys.at(-1), firstKey);
  await plugin.onUnload();
  await plugin.onLoad();
  assert.equal(keys.at(-1), firstKey);
  await settings({ projectEnabled: false });
  assert.notEqual(keys.at(-1), firstKey);
  assert.doesNotMatch((await read()).text, /Private background fact/);
  await settings({ aiReadEnabled: false });
  assert.equal(keys.at(-1), null);
  assert.equal(await read(), undefined);
  await settings({ aiReadEnabled: true, projectEnabled: true });
  assert.notEqual(keys.at(-1), firstKey);
  denied = true;
  await settings({ aiWriteEnabled: true });
  assert.equal((await policy()).accessKey, undefined);
  assert.ok((await tool.execute({ action: "recall" }, ctx)).memories.length);
});

test("panel management and the declared agent tool share durable memory through plugin lifecycle", { timeout: 60_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pi-memory-host-"));
  const previousPi = globalThis.pi;
  const tools = new Map();
  const events = new Map();
  const commands = new Map();
  const storedSettings = { predictionsEnabled: false, titlesEnabled: false };
  let completions = 0;
  let modelList = [];
  /** The model key each completion was asked for, in order. */
  const askModels = [];
  const prompts = require("../memory/prompts.js");
  globalThis.pi = {
    plugin: { getDataPath: async () => directory, getSettings: async () => ({ ...storedSettings }), setSettings: async (partial) => Object.assign(storedSettings, partial) },
    session: { getActive: async () => ({ sessionId: "session-1", projectPath: "/repo" }) },
    workspace: { get: async () => ({ projectId: "project-1", path: "/repo", name: "Repository" }) },
    models: { list: async () => modelList },
    commands: { register: async (command) => commands.set(command.id, command), unregister: async (id) => commands.delete(id) },
    events: { on: (name, handler) => events.set(name, handler), off: (name) => events.delete(name) },
    agent: {
      registerTool: async (tool) => tools.set(tool.name, tool),
      unregisterTool: async (name) => tools.delete(name),
      complete: async (input) => {
        completions++;
        askModels.push(input.modelKey);
        assert.equal(input.system, prompts.MEMORY_COMPRESSION_PROMPT, "only the compression prompt reaches a model here");
        const { entries, pendingWrite } = JSON.parse(input.messages[0].content);
        assert.equal(pendingWrite.content, "After compaction.");
        assert.equal(entries.some((entry) => "id" in entry), false);
        if (completions === 1) return { text: JSON.stringify({ memories: [{ sources: entries.map((entry) => entry.source), content: "Bananas." }] }) };
        return { text: JSON.stringify({ memories: [{ sources: entries.map((entry) => entry.source), content: "Use pnpm for projects 0 1 2 3 4 5 6 8" }] }) };
      },
    },
  };
  delete require.cache[require.resolve("../main.js")];
  const plugin = require("../main.js");
  t.after(async () => {
    await plugin.onUnload();
    globalThis.pi = previousPi;
    delete require.cache[require.resolve("../main.js")];
    await rm(directory, { recursive: true, force: true });
  });

  await plugin.onLoad();
  assert.equal(tools.has("memory"), false);
  assert.ok(manifest.permissions.includes("agent.tool.register"));
  assert.ok(
    manifest.permissions.includes("agent.extension"),
    "the resident policy is an agent extension, not a skill catalog line",
  );
  assert.deepEqual(manifest.contributes.agentExtensions, ["agent/memory-policy.mjs"]);
  const ctx = { sessionId: "session-1", mode: "agent", signal: new AbortController().signal };
  const initial = await plugin.onPanelInvoke("memory.state");
  assert.equal(initial.ok, true);
  assert.equal(initial.toolAvailable, true);
  assert.equal(initial.settings.enabled, false);

  let state = await plugin.onPanelInvoke("memory.save", { context: initial.context, scope: "project", content: "Use pnpm." });
  assert.equal(state.toolAvailable, true);
  assert.equal(state.entries[0].content, "Use pnpm.");
  await plugin.onPanelInvoke("memory.settings", { partial: { enabled: true } });
  assert.deepEqual(tools.get("memory").schema.properties.action.enum, ["recall"]);
  await plugin.onPanelInvoke("memory.settings", { partial: { aiReadEnabled: false } });
  assert.equal(tools.has("memory"), false);
  await plugin.onPanelInvoke("memory.settings", { partial: { aiReadEnabled: true } });
  state = await plugin.onPanelInvoke("memory.settings", { partial: { enabled: true, aiWriteEnabled: true } });
  const { execute, planSafeActions } = tools.get("memory");
  assert.deepEqual(planSafeActions, ["recall"]);
  assert.equal(state.toolAvailable, true);
  assert.equal((await execute({ action: "recall", query: "pnpm" }, ctx)).memories[0].content, "Use pnpm.");
  // The agent extension runs in the sidecar and cannot see these settings, so the
  // panel's switch is republished where it reads it — before the answer returns.
  const policyState = JSON.parse(await readFile(join(directory, "memory-policy.json"), "utf8"));
  assert.equal(policyState.enabled, true, "the memory switch is published for the extension");
  // An assistant write at user level lands in the panel's list immediately.
  const written = await execute({ action: "save", scope: "user", content: "Prefer short answers." }, ctx);
  assert.equal(written.memory.scope, "user");
  assert.equal(written.memory.content, "Prefer short answers.");
  state = await plugin.onPanelInvoke("memory.state");
  const added = state.entries.find((entry) => entry.scope === "user");
  assert.equal(added.source, "ai");
  assert.equal(state.entries.some((entry) => entry.scope === "user" && entry.content === "Prefer short answers."), true);

  // The panel edits the same record, which is where source changes to "manual".
  state = await plugin.onPanelInvoke("memory.save", { context: state.context, scope: "user", id: added.id, expectedRevision: added.revision, content: "Explain concisely." });
  assert.equal(state.entries.find((entry) => entry.id === added.id).revision, 2);
  assert.equal(state.entries.find((entry) => entry.id === added.id).source, "manual");
  const stale = await plugin.onPanelInvoke("memory.delete", { context: state.context, scope: "user", id: added.id, expectedRevision: 1 });
  assert.equal(stale.code, "MEMORY_CONFLICT");
  const removed = await plugin.onPanelInvoke("memory.delete", { context: state.context, scope: "user", id: added.id, expectedRevision: 2 });
  assert.equal(removed.toolAvailable, true);
  assert.equal(removed.entries.length, 1);

  // A full level is compacted by the model the panel pinned — not by the first
  // available one — and the write that needed the room still lands.
  modelList = [
    { key: "acme/first", label: "First", supportsReasoning: false, thinkingLevels: [] },
    { key: "acme/second", label: "Second", supportsReasoning: false, thinkingLevels: [] },
  ];
  await plugin.onPanelInvoke("memory.settings", { partial: { compactionModelKey: "acme/second" } });
  const filled = await plugin.onPanelInvoke("memory.state");
  for (let index = 0; index < 7; index += 1) {
    const written = await plugin.onPanelInvoke("memory.save", {
      context: filled.context,
      scope: "user",
      content: `Use pnpm for project ${index}.`.padEnd(500, "!"),
    });
    assert.equal(written.ok, true);
  }
  const pinned = await plugin.onPanelInvoke("memory.settings", { partial: { limits: { userEntries: 12 } } });
  assert.equal(pinned.settings.limits.userEntries, 12, "a threshold set from the page round-trips");
  assert.equal(pinned.settings.limits.userTotalChars, 4000, "and leaves the others alone");
  assert.equal(pinned.models.length, 2, "the page is handed the models its picker lists");
  assert.equal(pinned.limits.minimums.userEntries, 5, "and the floors it must respect");
  // 3,500 + 483 leaves the level exactly one short of its 4,000-character
  // ceiling, so the next write is the one that reaches it from the panel.
  assert.equal((await plugin.onPanelInvoke("memory.save", {
    context: filled.context,
    scope: "user",
    content: "Use pnpm for project 8.".padEnd(483, "!"),
  })).ok, true);
  const writeAfterThreshold = () => plugin.onPanelInvoke("memory.save", {
    context: filled.context,
    scope: "user",
    content: "After compaction.",
  });
  const original = await readFile(join(directory, "memory.v1.json"));
  assert.equal((await writeAfterThreshold()).code, "MEMORY_COMPACTION_INVALID");
  assert.deepEqual(await readFile(join(directory, "memory.v1.json")), original);
  const compacted = await writeAfterThreshold();
  assert.equal(compacted.compressed, true, "the panel is told the level was compacted");
  assert.equal(completions, 2, "one completion per attempted compression");
  assert.deepEqual(askModels, ["acme/second", "acme/second"], "both attempts use the pinned model");
  const activeUser = compacted.entries.filter((entry) => entry.scope === "user" && entry.validUntil === null);
  assert.equal(activeUser.length, 2, "the compacted entry and the new one");
  assert.equal(activeUser.some((entry) => entry.content === "After compaction."), true);
  completions = 0;

  await plugin.onUnload();
  assert.equal(tools.size, 0);
  assert.equal(events.size, 0);
  assert.equal(commands.size, 0);
  await assert.rejects(async () => execute({ action: "recall" }, ctx), { code: "MEMORY_UNAVAILABLE" });
  assert.equal((await plugin.onPanelInvoke("memory.state")).code, "MEMORY_UNAVAILABLE");

  await plugin.onLoad();
  const afterReload = await tools.get("memory").execute({ action: "recall" }, ctx);
  assert.equal(afterReload.memories.some((entry) => entry.content === "Use pnpm."), true);
  await assert.rejects(async () => execute({ action: "recall" }, ctx), { code: "MEMORY_UNAVAILABLE" });
  assert.equal(completions, 0);
  assert.equal(storedSettings.predictionsEnabled, false);
  assert.equal(storedSettings.enabled, undefined, "Memory does not pollute existing enhancement settings");
  const disk = JSON.parse(await readFile(join(directory, "memory.v1.json"), "utf8"));
  // A deleted entry stays on disk as superseded history rather than vanishing.
  const retired = disk.entries.find((entry) => entry.content === "Explain concisely.");
  assert.equal(retired.validUntil !== null, true, "the deleted entry is retired, not erased");
  assert.equal(disk.entries.find((entry) => entry.scope === "project").owner, "path:/repo");
  assert.equal(disk.entries.filter((entry) => entry.scope === "project" && entry.validUntil === null).length, 1);

  await plugin.onUnload();
  globalThis.pi.agent.registerTool = async () => { throw Object.assign(new Error("Tool permission not granted"), { code: "PERMISSION_DENIED" }); };
  await plugin.onLoad();
  const withoutGrant = await plugin.onPanelInvoke("memory.state");
  assert.equal(withoutGrant.toolAvailable, false);
  const manual = await plugin.onPanelInvoke("memory.save", { context: withoutGrant.context, scope: "user", content: "Manual management without tool access" });
  assert.equal(manual.ok, true);
  assert.equal(manual.toolAvailable, false);
  assert.equal((await plugin.onPanelInvoke("enhancements.panelState")).apiVersion, 6);
});
