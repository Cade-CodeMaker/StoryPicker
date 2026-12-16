const assert = require("node:assert/strict");
const fs = require("node:fs");
const test = require("node:test");
const vm = require("node:vm");

test("act selection includes hidden shots and preserves selections in other acts", () => {
  const source = fs.readFileSync("web/app.js", "utf8");
  const input = (kind, dataset) => ({
    dataset,
    checked: false,
    indeterminate: false,
    matches: (selector) => selector.split(", ").includes(`.${kind}`),
  });
  const first = input("act-check", { actId: "act-1", shotCount: "2" });
  const second = input("act-check", { actId: "act-2", shotCount: "1" });
  const empty = input("act-check", { actId: "act-3", shotCount: "0" });
  const visible = input("shot-check", { code: "shot-1" });
  const other = input("shot-check", { code: "shot-3" });
  const list = {
    querySelectorAll: (selector) => selector === ".act-check" ? [first, second, empty] : [visible, other],
  };
  const S = {
    state: {
      acts: [
        { id: "act-1", title: "Opening", position: 1, shot_count: 2 },
        { id: "act-2", title: "Middle", position: 2, shot_count: 1 },
        { id: "act-3", title: "Empty", position: 3, shot_count: 0 },
      ],
      shots: [
        { code: "shot-1", act_id: "act-1", images: [] },
        { code: "shot-2", act_id: "act-1", images: [], picked: "hidden.png" },
        { code: "shot-3", act_id: "act-2", images: [] },
      ],
    },
    selectedCodes: new Set(["shot-3"]),
    query: "",
    onlyUnpicked: false,
  };
  let onChange;
  let batchCount;
  const context = vm.createContext({
    S,
    $: () => list,
    esc: String,
    activeJob: () => null,
    renderShotJobDots() {},
    renderBatchBar: () => { batchCount = S.selectedCodes.size; },
    document: { addEventListener: (_, callback) => { onChange = callback; } },
  });
  const changeStart = source.indexOf('document.addEventListener("change",');
  vm.runInContext(source.slice(source.indexOf("function visibleShots()"),
    source.indexOf("function renderShotJobDots()")), context);
  vm.runInContext(source.slice(changeStart, source.indexOf('document.addEventListener("keydown",', changeStart)), context);

  context.renderShotList();
  assert.match(list.innerHTML, /class="act-check" data-act-id="act-3"[^>]+disabled/);
  assert.equal(empty.checked, false);
  S.onlyUnpicked = true;
  context.renderShotList();
  assert.doesNotMatch(list.innerHTML, /data-code="shot-2"/);
  assert.equal(second.checked, true);

  visible.checked = true;
  onChange({ target: visible });
  assert.equal(first.checked, false);
  assert.equal(first.indeterminate, true);
  assert.equal(batchCount, 2);

  first.checked = true;
  onChange({ target: first });
  assert.deepEqual([...S.selectedCodes].sort(), ["shot-1", "shot-2", "shot-3"]);
  assert.equal(first.checked, true);
  assert.equal(first.indeterminate, false);
  assert.equal(batchCount, 3);

  first.checked = false;
  onChange({ target: first });
  assert.deepEqual([...S.selectedCodes], ["shot-3"]);
  assert.equal(visible.checked, false);
  assert.equal(second.checked, true);
  assert.equal(batchCount, 1);

  context.toggleShotSelection(context.visibleShots());
  assert.deepEqual([...S.selectedCodes].sort(), ["shot-1", "shot-3"]);
  context.toggleShotSelection(S.state.shots);
  assert.deepEqual([...S.selectedCodes].sort(), ["shot-1", "shot-2", "shot-3"]);
  context.toggleShotSelection(context.visibleShots());
  assert.deepEqual([...S.selectedCodes], ["shot-2"], "clearing current results preserves hidden selections");
});
