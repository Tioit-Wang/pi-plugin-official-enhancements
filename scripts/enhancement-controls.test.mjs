import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";

const require = createRequire(import.meta.url);
const deferred = () => Promise.withResolvers();

async function host(t, stored = {}) {
  // A static specifier: the cache entry is dropped by its resolved path, then the
  // same literal require re-executes the module. A computed `require(entry)` would
  // be a dynamic module load for anyone auditing what this package can do.
  const entry = require.resolve("../main.js");
  delete require.cache[entry];
  const plugin = require("../main.js");
  const requests = [], writes = [], events = [], titles = [];
  let turnEnded;
  const api = {
    plugin: {
      getSettings: async () => ({ ...stored }),
      setSettings: async (patch) => { writes.push(patch); Object.assign(stored, patch); },
    },
    app: { getAppearance: async () => ({ locale: "zh-CN" }) },
    agent: {
      registerTool: async () => {},
      complete: async (request) => { requests.push(request); return { text: "Example" }; },
    },
    ui: {},
    models: { list: async () => [{ key: "test/model", isDefault: true }] },
    session: {
      getActive: async () => ({ sessionId: "s1", modelKey: "test/model" }),
      listMessages: async () => ({ items: [{ role: "user", content: "Earlier message" }] }),
      getAutoTitleContext: async () => ({ expectedTitle: "New", userPrompt: "@src/view/App.jsx", assistantReply: "What would you like to do with it?" }),
      setAutoTitle: async (value) => { titles.push(value); return { updated: true }; },
    },
    composer: {
      suggest: async () => { events.push("show"); return { shown: true }; },
      clearSuggestion: async () => { events.push("clear"); },
    },
    events: { on: (_, handler) => { turnEnded = handler; }, off: () => { turnEnded = null; } },
  };
  globalThis.pi = api;
  await plugin.onLoad();
  t.after(() => plugin.onUnload());
  return {
    api, plugin, stored, requests, writes, events, titles,
    save: (partial) => plugin.onPanelInvoke("enhancements.saveSettings", partial),
    state: () => plugin.onPanelInvoke("enhancements.panelState"),
    turn: (id, reason = "completed") => turnEnded({ reason, sessionId: "s1", turnId: id }),
  };
}

test("overlapping saves persist only their own fields and a rejected write does not poison the queue", { timeout: 5000 }, async (t) => {
  const h = await host(t, { unrelated: true });
  const originalWrite = h.api.plugin.setSettings;
  const held = deferred(), started = deferred();
  h.api.plugin.setSettings = async (patch) => {
    if (patch.enhancementPrompt) { started.resolve(); await held.promise; }
    if (patch.titleMaxChars) throw Object.assign(new Error("Disk unavailable"), { code: "EIO" });
    return originalWrite(patch);
  };
  const prompt = h.save({ enhancementPrompt: "Edited prompt" });
  await started.promise;
  const toggle = h.save({ predictionsEnabled: false });
  await new Promise(setImmediate);
  assert.deepEqual(h.writes, []);
  held.resolve();
  const results = await Promise.all([prompt, toggle]);
  assert.ok(results.every((result) => result.ok));
  assert.deepEqual(h.writes, [{ enhancementPrompt: "Edited prompt" }, { predictionsEnabled: false }]);
  assert.deepEqual(h.stored, { unrelated: true, enhancementPrompt: "Edited prompt", predictionsEnabled: false });
  assert.equal(results[1].settings.enhancementPrompt, "Edited prompt");
  assert.equal((await h.save({ titleMaxChars: 60 })).code, "EIO");
  assert.equal((await h.state()).settings.titleMaxChars, 48);
  assert.equal((await h.save({ titlesEnabled: false })).ok, true);
});

test("switching off invalidates in-flight suggestions, titles, transforms, and model tests", { timeout: 5000 }, async (t) => {
  const h = await host(t);
  const completions = deferred(), started = deferred();
  h.api.agent.complete = async (request) => {
    h.requests.push(request);
    if (h.requests.length === 4) started.resolve();
    return completions.promise;
  };
  const turn = h.turn("old");
  const transform = assert.rejects(h.plugin.onComposerTransform({ text: "Clarify this draft" }), {
    code: "ENHANCEMENT_DISABLED", message: /已关闭/,
  });
  const testModel = h.plugin.onPanelInvoke("enhancements.testModel");
  await started.promise;
  const queued = h.turn("queued");
  await new Promise(setImmediate);
  assert.equal(h.requests.length, 5, "only the second suggestion reached the model; the title is queued");
  await h.save({ predictionsEnabled: false, titlesEnabled: false, promptEnhancementEnabled: false });
  assert.equal((await h.plugin.onPanelInvoke("enhancements.testModel")).code, "ENHANCEMENT_DISABLED");
  assert.equal(h.events.at(-1), "clear");
  await h.save({ predictionsEnabled: true, titlesEnabled: true, promptEnhancementEnabled: true });
  completions.resolve({ text: "Late result" });
  const [, , [queuedTitle]] = await Promise.all([turn, transform, queued]);
  assert.equal(queuedTitle.reason, "queued");
  assert.equal((await testModel).code, "ENHANCEMENT_DISABLED");
  assert.deepEqual(h.titles, []);
  // The second turn may have also reached the model, but none of those results can be published.
  assert.deepEqual(h.events, ["clear"]);
  await h.turn("new");
  assert.equal(h.titles.at(-1)?.title, "Late result");
  assert.equal(h.events.at(-1), "show");
});

test("disable clears even a suggestion already being handed off to the host", { timeout: 5000 }, async (t) => {
  const h = await host(t, { titlesEnabled: false });
  const handoff = deferred(), started = deferred();
  h.api.composer.suggest = async () => {
    started.resolve();
    await handoff.promise;
    h.events.push("show");
    return { shown: true };
  };
  const turn = h.turn("pending");
  await started.promise;
  const toggle = h.save({ predictionsEnabled: false });
  handoff.resolve();
  await Promise.all([turn, toggle]);
  assert.deepEqual(h.events, ["show", "clear"]);
});

test("path-only title input includes the real length budget, not file contents", { timeout: 5000 }, async (t) => {
  const h = await host(t, { predictionsEnabled: false, titleMaxChars: 21 });
  await h.turn("cancelled", "aborted");
  assert.deepEqual(h.requests, []);
  await h.turn("path");
  assert.equal(h.requests.length, 1);
  assert.match(h.requests[0].system, /short file or folder name.*do not invent a task/);
  assert.equal(h.requests[0].messages[0].content, "Title character budget: 21\n\nUser prompt:\n@src/view/App.jsx\n\nAssistant response (if available):\nWhat would you like to do with it?");
  assert.match((await h.state()).promptDefaults.enhancementPrompt, /return it unchanged/);
});
