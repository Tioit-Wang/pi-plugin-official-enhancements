"use strict";

// Accept a single plain line from a model that ignored the JSON wire format.
// Do not mistake broken arrays or explanatory multi-line text for suggestions.
function parseCandidates(value, normalize) {
  if (typeof value !== "string") return [];
  const raw = value.trim().replace(/^```(?:json)?\s*\n([\s\S]*?)\n```$/i, "$1").trim();
  let entries;
  try {
    const parsed = JSON.parse(raw);
    entries = Array.isArray(parsed) ? parsed : typeof parsed === "string" ? [parsed] : [];
  } catch {
    entries = raw && !/^[\[{`]|[\r\n]/.test(raw) ? [raw] : [];
  }
  const candidates = [];
  const seen = new Set();
  for (const item of entries) {
    const text = normalize(item);
    const key = text.toLowerCase();
    if (!text || seen.has(key)) continue;
    seen.add(key);
    candidates.push(text);
    if (candidates.length === 3) break;
  }
  return candidates;
}

function pathTitle(value) {
  if (typeof value !== "string") return "";
  let input = value.trim();
  if (input.startsWith("@")) input = input.slice(1);
  const quoted = /^(?:"[^"\r\n]+"|'[^'\r\n]+'|`[^`\r\n]+`)$/.test(input);
  if (quoted) input = input.slice(1, -1);
  if (!input || /[\r\n<>|?*]|:\/\//.test(input) || (!quoted && /\s/.test(input))) return "";
  const clean = input.replace(/:\d+(?::\d+)?$/, "").replace(/[\\/]+$/, "");
  if (!clean || (!/[\\/]/.test(input) && !/^[\w@.\-]+\.[\w\-]+$/u.test(clean))) return "";
  const parts = clean.split(/[\\/]/);
  const name = parts.at(-1);
  if (parts.some((part, index) => part.includes(":") && (index !== 0 || !/^[a-z]:$/i.test(part)))) return "";
  return name === "." || name === ".." || /^[a-z]:$/i.test(name) ? "" : name;
}

module.exports = { pathTitle, parseCandidates };
