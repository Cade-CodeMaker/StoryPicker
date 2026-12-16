const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

const source = fs.readFileSync("web/app.js", "utf8");
const handlers = {};
let rerendered = false;
const button = { dataset: { act: "select-shot", code: "shot-1" }, classList: { toggle() {} } };
const target = {
  dataset: { renameShot: "shot-1" }, textContent: "Original",
  closest: () => target, querySelector: () => null,
  replaceChildren(input) { this.input = input; },
};
const context = {
  document: {
    addEventListener: (type, fn) => { handlers[type] = fn; },
    querySelectorAll: (selector) => selector === ".shot-actions-menu[open]" ? [] : [button],
    createElement: () => ({ focus() {}, select() {}, addEventListener() {} }),
  },
  S: { editing: null, selectedCode: null },
  leaveEdit: async () => true,
  closeSizePicker() {}, renderView() {}, syncHash() {}, renderSizePicker() {},
  render() { rerendered = true; },
};
const clickStart = source.indexOf('document.addEventListener("click", async (e) => {');
const clickEnd = source.indexOf('document.addEventListener("input",', clickStart);
const dblStart = source.indexOf('document.addEventListener("dblclick", async (event) => {');
const dblEnd = source.indexOf('document.addEventListener("dragstart",', dblStart);
assert.ok(clickStart >= 0 && clickEnd > clickStart && dblStart >= 0 && dblEnd > dblStart);
vm.runInNewContext(source.slice(clickStart, clickEnd), context);
vm.runInNewContext(source.slice(dblStart, dblEnd), context);

(async () => {
  await handlers.click({ target: { closest: () => button } });
  assert.equal(context.S.selectedCode, "shot-1");
  assert.equal(rerendered, false, "selection must preserve the title element for dblclick");
  await handlers.dblclick({ target, preventDefault() {}, stopPropagation() {} });
  assert.equal(target.input.value, "Original");
  console.log("Shot double-click rename passed");
})().catch((error) => { console.error(error); process.exitCode = 1; });
