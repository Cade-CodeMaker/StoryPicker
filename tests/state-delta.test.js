const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const test = require("node:test");

const source = fs.readFileSync("web/app.js", "utf8");
const merge = vm.runInNewContext(source.slice(source.indexOf("function mergeState("),
  source.indexOf("const cachedStories")) + "\nmergeState");

test("snapshot deltas preserve details and use authoritative order and membership", () => {
  const images = [{ file: "a.png", generation: { prompts: [] } }];
  const state = {
    revision: "old", groups: [{ id: "group" }],
    shots: [{ id: "a", label: "A1P1", images }, { id: "b" }, { id: "c" }],
  };
  const moved = merge(state, {
    base: "old", revision: "new",
    shots: [{ id: "b" }, { id: "a", label: "A1P2" }, { id: "d", images: [] }],
  });
  assert.equal(moved.shots[0], state.shots[1]);
  assert.equal(moved.shots[1].images, images);
  assert.equal(moved.shots[1].label, "A1P2");
  assert.equal(state.shots[0].label, "A1P1");
  assert.equal(moved.shots[2].id, "d");
  assert.equal(moved.groups, state.groups);
  assert.equal(moved.shots.length, 3);
  assert.throws(() => merge(moved, { base: "old" }));
  assert.equal(merge(moved, state), state);
  assert.equal(merge(moved, { base: "new", groups: [] }).groups.length, 0);
});
