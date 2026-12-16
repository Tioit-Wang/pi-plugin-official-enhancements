/** Exercise the real memory component in an isolated Electron window with a host-edge fake. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const require = createRequire(import.meta.url);
const { build } = require("esbuild");
const root = join(dirname(fileURLToPath(import.meta.url)), "..");

const browserTest = String.raw`
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryPanel } from "./src/view/MemoryPanel.jsx";
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const assert = (condition, message) => { if (!condition) throw new Error(message); };
const clone = (value) => JSON.parse(JSON.stringify(value));
const entry = (id, scope, content, extra = {}) => ({
  id, scope, content, source: "manual", revision: 1,
  title: "", createdAt: "2026-10-30T00:00:00Z", updatedAt: "2026-10-30T00:00:00Z",
  validUntil: null, supersededBy: null, ...extra,
});
const state = {
  ok: true,
  settings: { enabled: false, userEnabled: true, projectEnabled: true, aiReadEnabled: true, aiWriteEnabled: false },
  context: { sessionId: "s1", projectKey: "p1", projectLabel: "Project One" },
  entries: [],
  limits: { user: { contentChars: 500 }, project: { contentChars: 2000 } },
  toolAvailable: true,
};
const calls = [];
const listeners = new Map();
let nextReply = null;
let counter = 0;
const bridge = {
  on(name, handler) { listeners.set(name, handler); return () => listeners.delete(name); },
  async invoke(channel, payload = {}) {
    calls.push({ channel, payload });
    if (channel === "app.getAppearance") return { locale: "zh-CN", base: "light" };
    if (nextReply) { const reply = nextReply; nextReply = null; return reply(channel, payload); }
    if (channel === "memory.settings") Object.assign(state.settings, payload.partial);
    if (channel === "memory.save") {
      if (payload.id) {
        const existing = state.entries.find((item) => item.id === payload.id);
        assert(existing.revision === payload.expectedRevision, "Edit must carry revision");
        existing.content = payload.content;
        existing.title = payload.title;
        existing.revision += 1;
        existing.source = "manual";
      } else {
        state.entries.push(entry("m" + ++counter, payload.scope, payload.content, { title: payload.title ?? "" }));
      }
    }
    if (channel === "memory.delete") {
      const existing = state.entries.find((item) => item.id === payload.id);
      assert(existing.revision === payload.expectedRevision, "Delete must carry revision");
      state.entries = state.entries.filter((item) => item.id !== payload.id);
    }
    return clone(state);
  },
};
const container = document.getElementById("root");
let app = createRoot(container);
const buttons = () => [...container.querySelectorAll("button")];
const button = (label) => buttons().find((node) => node.textContent === label);
const aria = (label) => container.querySelector('[aria-label="' + label + '"]');
const toolbarButton = (label) => [...container.querySelectorAll(".oe-toolbar button")]
  .find((node) => node.textContent === label);
const field = (id) => container.querySelector("#" + id);
const tick = () => new Promise((resolve) => window.setTimeout(resolve, 0));
const clickOn = async (node, description) => {
  assert(node && !node.disabled, "Enabled control missing: " + description);
  await act(async () => { node.click(); await tick(); });
};
const click = (label) => clickOn(button(label), label);
const setValue = async (node, value) => {
  assert(node && !node.disabled, "Input is available: " + JSON.stringify({ tag: node?.tagName ?? null }));
  const prototype = node.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(prototype, "value").set.call(node, value);
  await act(async () => node.dispatchEvent(new Event("input", { bubbles: true })));
};
const text = () => container.textContent;
const run = async () => {
  await act(async () => app.render(<MemoryPanel bridge={bridge} />));
  assert(text().includes("用户级别") && text().includes("项目级别"), "Two localized levels render");
  assert(!text().includes("会话级别"), "The session level is gone");
  assert(container.querySelectorAll('[role="switch"]').length === 3, "Three independent switches render");
  assert(text().includes("记忆设置") && text().includes("已关闭"), "Settings state is summarised");
  assert(text().includes("AI 记忆已关闭"), "Off state is explicit");
  assert(!text().includes("确认"), "Nothing waits for a confirmation");
  assert(!field("memory-content"), "The detail pane starts without a form");
  assert(text().includes("在左侧选择一条记忆"), "The empty detail pane explains itself");

  // Create: the form opens from the workspace header, not from a stray field.
  await clickOn(button("新建记忆"), "新建记忆");
  assert(field("memory-content"), "New memory opens the editor");
  assert(button("添加记忆").disabled, "Empty memory cannot be submitted");
  const pay = "Prefer concise answers <img src=x onerror=alert(1)>";
  await setValue(field("memory-content"), pay);
  await setValue(field("memory-title"), "回答风格");
  await click("添加记忆");
  assert(text().includes("Prefer concise answers"), "Manual save works while AI memory is off");
  assert(!container.querySelector("img"), "Memory text is rendered as text, never HTML");
  assert(!field("memory-content"), "A saved draft closes the form");
  assert(aria("编辑") && aria("删除"), "The saved record is shown with its own actions");

  // Read first, then edit: the row opens the record, the pencil opens the form.
  await clickOn(aria("编辑"), "编辑");
  assert(document.activeElement === field("memory-content"), "Edit focuses the text field");
  await setValue(field("memory-content"), "Prefer concise English answers");
  await click("保存修改");
  assert(state.entries[0].revision === 2, "Edit persisted with optimistic revision");
  assert(!field("memory-content"), "Saving returns to the record");

  // Search narrows this level only.
  await setValue(container.querySelector('input[type="search"]'), "missing");
  assert(text().includes("没有匹配的记忆"), "Search has a meaningful empty state");
  await setValue(container.querySelector('input[type="search"]'), "");

  // Delete asks once, in the record, and can be cancelled.
  await clickOn(aria("删除"), "删除");
  assert(button("确认删除"), "Delete first asks for confirmation");
  await click("取消");
  assert(!button("确认删除"), "Delete can be cancelled");
  assert(!calls.some((call) => call.channel === "memory.delete"), "Cancel writes nothing");
  await clickOn(aria("删除"), "删除");
  await click("确认删除");
  assert(state.entries.length === 0 && text().includes("记忆已删除"), "Confirmed delete updates the list");
  assert(text().includes("在左侧选择一条记忆"), "The detail pane clears with the record");

  // The level switch lives in the workspace toolbar, not in the settings block.
  await clickOn(toolbarButton("项目级别"), "项目级别");
  assert(text().includes("Project One"), "Project ownership is visible");
  await clickOn(button("新建记忆"), "新建记忆");
  await setValue(field("memory-content"), "Use pnpm in this project");
  await click("添加记忆");
  const projectCall = calls.filter((call) => call.channel === "memory.save").at(-1);
  assert(projectCall.payload.context.projectKey === "p1" && projectCall.payload.scope === "project", "Save uses the rendered project identity");

  // A context change resets the workspace rather than carrying a stale draft.
  await clickOn(button("新建记忆"), "新建记忆");
  await setValue(field("memory-content"), "An unsaved project draft");
  state.context = { sessionId: "s2", projectKey: "p2", projectLabel: "Project Two" };
  state.entries = [];
  await act(async () => window.dispatchEvent(new Event("focus")));
  assert(!field("memory-content"), "Context change clears the draft");
  assert(text().includes("项目或会话已切换"), "Context change is explained");

  // Switches persist independently and keep the stored value on a failed write.
  await clickOn(aria("启用记忆"), "启用记忆");
  await clickOn(aria("AI 写入"), "AI 写入");
  assert(state.settings.enabled && state.settings.aiWriteEnabled, "Switches persist independently");
  nextReply = async () => ({ ok: false, message: "Settings could not be saved." });
  await clickOn(aria("AI 写入"), "AI 写入");
  assert(aria("AI 写入").getAttribute("aria-checked") === "true", "Failed settings write keeps the persisted switch value");

  nextReply = async () => ({ ok: false, code: "MEMORY_CONTEXT_CHANGED", message: "The session changed; refresh before saving." });
  await clickOn(button("新建记忆"), "新建记忆");
  await setValue(field("memory-content"), "Preserve this failed draft");
  await click("添加记忆");
  assert(container.querySelector('[role="alert"]').textContent.includes("请刷新"), "Backend errors are localized");
  assert(field("memory-content").value === "Preserve this failed draft", "Failed save preserves text without automatic retry");
  assert(state.entries.length === 0, "Failed save does not invent a row");
  await clickOn(aria("刷新"), "刷新");
  assert(!container.querySelector('[role="alert"]'), "Successful refresh clears the old error");

  let resolveOld;
  const old = clone(state);
  old.entries = [entry("old", "user", "STALE RESPONSE")];
  nextReply = () => new Promise((resolve) => { resolveOld = resolve; });
  await act(async () => window.dispatchEvent(new Event("focus")));
  state.context = { sessionId: null, projectKey: null, projectLabel: null };
  await act(async () => window.dispatchEvent(new Event("focus")));
  await act(async () => resolveOld(old));
  assert(!text().includes("STALE RESPONSE"), "Late reads cannot replace newer state");

  // With no project selected, the project level stays visible but unusable.
  await act(async () => window.dispatchEvent(new Event("focus")));
  const projectLevel = [...container.querySelectorAll(".oe-toolbar button")]
    .find((node) => node.textContent.startsWith("项目级别"));
  assert(projectLevel && projectLevel.disabled, "An unavailable level cannot be selected");
  assert(!text().includes("会话级别"), "No session level is offered");

  state.toolAvailable = false;
  await clickOn(aria("刷新"), "刷新");
  assert(aria("AI 召回") && aria("AI 召回").disabled && aria("AI 写入").disabled, "Missing tool grants disable AI switches");
  assert(text().includes("授予 Agent 工具权限") && button("新建记忆"), "Permission guidance preserves manual management");

  await act(async () => listeners.get("appearance:changed")({ locale: "en", base: "dark" }));
  assert(text().includes("Memories") && text().includes("User"), "Locale follows host appearance changes");
  await act(async () => app.unmount());
  assert(!listeners.has("appearance:changed"), "Appearance subscription is disposed");
  const before = calls.filter((call) => call.channel === "memory.state").length;
  app = createRoot(container);
  await act(async () => app.render(<MemoryPanel bridge={bridge} disabled />));
  assert(calls.filter((call) => call.channel === "memory.state").length === before, "Old plugin processes receive no memory calls");
  assert(!container.querySelector(".oe-toolbar") && text().includes("重新加载"), "A stale process shows no controls at all");
  await act(async () => app.unmount());
  const settings = { predictionsEnabled: true, suggestionCount: 1, suggestionControls: false, suggestionRegenerate: false };
  window.pluginBridge = {
    invoke: async (channel, payload) => {
      if (channel === "app.getAppearance") return { locale: "zh-CN", base: "dark" };
      if (channel === "enhancements.saveSettings") Object.assign(settings, payload);
      return { apiVersion: 6, settings: clone(settings), suggestionSupported: true, candidateSuggestions: true, sessionSuggestions: true };
    },
  };
  await act(async () => { await import("./src/view/App.jsx"); });
  await click("下一条消息建议");
  const count = aria("每次生成的备选条数");
  assert(count.value === "1" && count.options.length === 3, "Three choices default to one");
  await act(async () => { count.value = "3"; count.dispatchEvent(new Event("change", { bubbles: true })); });
  const slotToggle = () => aria("在输入框左下角显示切换和采纳按钮");
  await clickOn(slotToggle(), "slot toggle");
  assert(settings.suggestionCount === 3 && settings.suggestionControls && !settings.suggestionRegenerate, "Slot works without regeneration");
  await clickOn(aria("显示重新生成按钮"), "regenerate toggle");
  await clickOn(slotToggle(), "slot toggle");
  assert(!settings.suggestionControls && settings.suggestionRegenerate, "Regeneration works without the group");
  window.memoryTestResult = { ok: true };
};
run().catch((error) => { window.memoryTestResult = { ok: false, message: error.stack || String(error) }; });
`;

test("memory settings user path in an isolated renderer", { timeout: 120_000 }, async () => {
  const scratch = await mkdtemp(join(tmpdir(), "pi-memory-ui-"));
  try {
    const compiled = await build({
      stdin: { contents: browserTest, loader: "jsx", resolveDir: root },
      bundle: true, write: false, format: "iife", platform: "browser", target: "chrome120",
      define: { "process.env.NODE_ENV": '"development"' },
    });
    await writeFile(join(scratch, "test.js"), compiled.outputFiles[0].text);
    await writeFile(join(scratch, "index.html"), '<!doctype html><html><head><meta charset="UTF-8"></head><body><div id="root"></div><script src="test.js"></script></body></html>');
    await writeFile(join(scratch, "main.cjs"), `
      const { app, BrowserWindow } = require("electron");
      const path = require("node:path");
      app.setPath("userData", path.join(__dirname, "profile"));
      app.whenReady().then(async () => {
        const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true } });
        await win.loadFile(path.join(__dirname, "index.html"));
        const result = await win.webContents.executeJavaScript(
          "new Promise(resolve => { const check = () => window.memoryTestResult ? resolve(window.memoryTestResult) : requestAnimationFrame(check); check(); })"
        );
        console.log("MEMORY_UI_RESULT " + JSON.stringify(result));
        app.exit(result.ok ? 0 : 1);
      }).catch(error => { console.error(error); app.exit(1); });
    `);
    const result = await new Promise((resolve, reject) => {
      const env = { ...process.env };
      delete env.ELECTRON_RUN_AS_NODE;
      const child = spawn(require("electron"), [join(scratch, "main.cjs")], { env, stdio: ["ignore", "pipe", "pipe"] });
      let output = "";
      child.stdout.on("data", (chunk) => { output += chunk; });
      child.stderr.on("data", (chunk) => { output += chunk; });
      const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error("Memory UI test exceeded 100 seconds\n" + output)); }, 100_000);
      child.once("error", (error) => { clearTimeout(timer); reject(error); });
      child.once("exit", (code, signal) => { clearTimeout(timer); resolve({ code, output: signal ? output + "\nSignal: " + signal : output }); });
    });
    assert.equal(result.code, 0, result.output);
    assert.match(result.output, /MEMORY_UI_RESULT .*"ok":true/, result.output);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});
