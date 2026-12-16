const assert = require("node:assert/strict");
const fs = require("node:fs");
const test = require("node:test");
const vm = require("node:vm");

const source = fs.readFileSync("web/app.js", "utf8");
const key = "story-picker-tabs-v1";

function storage() {
  const items = new Map();
  return {
    setItem: (key, value) => items.set(key, value),
    getItem: (key) => items.get(key) ?? null,
  };
}

function workspace(localStorage, sessionStorage, hash = "") {
  const context = vm.createContext({
    TABS_STORE: key,
    S: {
      tabs: [],
      tabRoutes: {},
      storyId: null,
      lib: { stories: [{ id: "first" }, { id: "second" }], default_story: "first" },
    },
    window: { localStorage, sessionStorage },
    location: { hash },
  });
  vm.runInContext(source.slice(source.indexOf("function loadTabsState()"),
    source.indexOf("function routeRest()")), context);
  vm.runInContext(source.slice(source.indexOf("function parseRoute()"),
    source.indexOf("async function refreshLibraryQuiet()")), context);
  return context;
}

test("a fresh browser tab restores the last story, view, and open story tabs", () => {
  const local = storage();
  const original = workspace(local, storage());
  original.S.tabs = ["first", "second"];
  original.S.storyId = "second";
  original.S.tabRoutes = { second: { tab: "shots", rest: "shot-example" } };
  original.persistTabs();

  const reopened = workspace(local, storage());
  const saved = reopened.loadTabsState();
  reopened.S.tabs = saved.tabs;
  reopened.S.tabRoutes = saved.routes;
  assert.deepEqual([...saved.tabs], ["first", "second"]);
  assert.deepEqual({ ...reopened.initialStoryRoute(saved) },
    { story: "second", tab: "shots", rest: "shot-example" });

  reopened.location.hash = "#/first/anchors/2";
  assert.deepEqual({ ...reopened.initialStoryRoute(saved) },
    { story: "first", tab: "anchors", rest: "2" });
});

test("existing tabs retain their own workspace and invalid storage falls back", () => {
  const local = storage();
  const session = storage();
  local.setItem(key, JSON.stringify({ tabs: ["second"], active: "second" }));
  session.setItem(key, JSON.stringify({ tabs: ["first"], active: "first" }));
  const tab = workspace(local, session);
  assert.equal(tab.loadTabsState().active, "first");
  session.setItem(key, "invalid JSON");
  assert.equal(tab.loadTabsState().active, "second");
  assert.equal(tab.initialStoryRoute({ active: "archived-story" }).story, "first");
});
