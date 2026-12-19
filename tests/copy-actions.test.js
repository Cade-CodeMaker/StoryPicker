const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

// Exercise the real delegated click handler with representative copy buttons.
const source = fs.readFileSync("web/app.js", "utf8");
const start = source.indexOf('document.addEventListener("click", async (e) => {');
const end = source.indexOf('document.addEventListener("input",', start);
assert.ok(start >= 0 && end > start);
let handler;
let copied;
let dialogAction;
const context = {
  document: { addEventListener: (_, fn) => { handler = fn; }, querySelectorAll: () => [] },
  S: { state: { shots: [{ code: "C1P33", prompt: "P33 prompt" }] } },
  copyText: (text) => { copied = text; },
  handleCopyAct: (act) => { dialogAction = act; },
  findGroup: () => ({ prompt: "group prompt" }),
  findLightboxItem: () => ({
    embedded: "image prompt",
    generation: { prompts: [{ text: "first" }, { text: "short\nnegative" }] },
  }),
  findExport: () => ({ prompt: "export prompt" }),
};
vm.runInNewContext(source.slice(start, end), context);

async function click(act, data = {}) {
  const el = { dataset: { act, ...data } };
  await handler({ target: { closest: () => el } });
}

(async () => {
  for (const [act, data, expected] of [
    ["copy-prompt", { code: "C1P33" }, "P33 prompt"],
    ["copy-group", { group: "g" }, "group prompt"],
    ["copy-embedded", { file: "f" }, "image prompt"],
    ["copy-embedded", { file: "f", index: "1" }, "short\nnegative"],
    ["copy-filename", { file: "镜头 01 & 02.png" }, "镜头 01 & 02.png"],
    ["copy-export", { file: "f" }, "export prompt"],
  ]) {
    copied = undefined;
    await click(act, data);
    assert.equal(copied, expected, act);
  }
  for (const act of ["copy-close", "copy-preview", "copy-create"]) {
    dialogAction = undefined;
    await click(act);
    assert.equal(dialogAction, act);
  }
  console.log("Copy action routing passed");
})().catch((error) => { console.error(error); process.exitCode = 1; });
