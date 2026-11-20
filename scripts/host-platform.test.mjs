import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
const require = createRequire(import.meta.url);
const { pathTitle } = require("../turn-output.js");

async function setup(t, { modern = true, prompt = "Explain the parser", target = "opaque", settings = {} } = {}) {
  delete require.cache[require.resolve("../main.js")];
  const plugin = require("../main.js");
  const handlers = new Map();
  const titles = [], completions = [], offers = [], lookups = [];
  globalThis.pi = {
    app: modern ? { getCapabilities: async () => ({ sessionUserMessagePersisted: true, composerSuggestionCandidates: true }) } : {},
    plugin: { getSettings: async () => ({ ...settings }), setSettings: async (patch) => Object.assign(settings, patch) },
    events: { on: (event, fn) => handlers.set(event, fn), off: (event) => handlers.delete(event) },
    models: { list: async () => [{ key: "test/default", isDefault: true }, { key: "test/session" }] },
    agent: {
      registerTool: async () => {},
      complete: async (request) => {
        completions.push(request);
        return { text: request.system.includes("next message") ? (modern ? '["Explain", "explain", "", "Test it", "Show an example", "Extra"]' : "Explain") : "Parser explanation" };
      },
    },
    session: {
      getActive: async () => ({ sessionId: "s1", modelKey: "test/default" }),
      listMessages: async () => ({ items: [{ role: "user", content: prompt }] }),
      getAutoTitleContext: async () => ({ userPrompt: prompt, expectedTitle: "New", modelKey: "test/session", assistantReply: "Do not use this for immediate titles." }),
      setAutoTitle: async (input) => { titles.push(input); return { updated: true }; },
    },
    composer: {
      getSuggestionTarget: async (input) => { lookups.push(input); return target; },
      suggestCandidates: async (input) => { offers.push(input); return { shown: true }; },
      suggest: async (input) => { offers.push(input); return { shown: true }; },
      clearSuggestion: async () => {},
    },
  };
  await plugin.onLoad();
  t.after(() => plugin.onUnload());
  const base = { sessionId: "s1", turnId: "t1" };
  return { plugin, handlers, titles, completions, offers, lookups,
    commit: () => handlers.get("session:userMessagePersisted")({ ...base, messageId: "m1" }),
    end: () => handlers.get("session:turnEnded")({ ...base, reason: "completed" }),
  };
}

test("titles start on persistence with only the first user message, without counting turn end again", async (t) => {
  const f = await setup(t, { settings: { predictionsEnabled: false } });
  await Promise.all([f.commit(), f.commit()]);
  assert.equal(f.completions.length, 1);
  assert.equal(f.completions[0].modelKey, "test/session");
  assert.match(f.completions[0].messages[0].content, /Explain the parser/);
  assert.doesNotMatch(f.completions[0].messages[0].content, /Do not use this/);
  assert.deepEqual(f.titles, [{ sessionId: "s1", expectedTitle: "New", title: "Parser explanation" }]);
  await f.end();
  assert.equal(f.completions.length, 1);
});

test("path-only titles skip the model and preserve a short name", async (t) => {
  const f = await setup(t, { prompt: '@"C:\\My Projects\\src\\App.jsx"' });
  await f.commit();
  assert.equal(f.titles[0].title, "App.jsx");
  assert.equal(f.completions.length, 0);
  assert.equal(pathTitle("@packages/agent-runtime/"), "agent-runtime");
  assert.equal(pathTitle("@src/App.jsx fix the title"), "");
  assert.equal(pathTitle("@src/App.jsx:21:6"), "App.jsx");
});

test("one completion yields at most three unique suggestions for the authenticated target", async (t) => {
  const f = await setup(t);
  await Promise.all([f.end(), f.end()]);
  assert.deepEqual(f.lookups, [{ sessionId: "s1", turnId: "t1" }]);
  assert.equal(f.completions.length, 1);
  assert.deepEqual(f.offers.map(({ target, candidates }) => ({ target, candidates })), [
    { target: "opaque", candidates: ["Explain", "Test it", "Show an example"] },
  ]);
});

test("unavailable candidate target spends no completion or transcript read", async (t) => {
  const f = await setup(t, { target: null });
  globalThis.pi.session.listMessages = () => { throw new Error("must not read"); };
  await f.end();
  assert.equal(f.completions.length, 0);
  assert.equal(f.offers.length, 0);
});

test("legacy host uses only turn end and the single-suggestion API", async (t) => {
  const f = await setup(t, { modern: false });
  assert.equal(f.handlers.has("session:userMessagePersisted"), false);
  await f.end();
  assert.equal(f.titles.length, 1);
  assert.equal(f.lookups.length, 0);
  assert.equal(f.offers[0].text, "Explain");
});

test("switching off while a model is running discards the result, even after re-enabling", { timeout: 3000 }, async (t) => {
  const f = await setup(t);
  const pending = Promise.withResolvers(), started = Promise.withResolvers();
  globalThis.pi.agent.complete = () => { started.resolve(); return pending.promise; };
  const run = f.commit();
  await started.promise;
  const save = (value) => f.plugin.onPanelInvoke("enhancements.saveSettings", { titlesEnabled: value });
  assert.equal((await save(false)).ok, true);
  assert.equal((await save(true)).ok, true);
  pending.resolve({ text: "Too late" });
  await run;
  assert.deepEqual(f.titles, []);
});
