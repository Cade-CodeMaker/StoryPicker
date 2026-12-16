const assert = require("node:assert/strict");
const fs = require("node:fs");
const test = require("node:test");
const vm = require("node:vm");

test("opening an exported picture focuses Close and restores focus to its card", () => {
  const source = fs.readFileSync("web/app.js", "utf8");
  const opener = { isConnected: true, focus: () => { document.activeElement = opener; } };
  const close = { dataset: { act: "lb-close" }, focus: () => { document.activeElement = close; } };
  const preview = {
    hidden: true,
    contains: (element) => element === close,
    querySelectorAll: () => [],
    querySelector: (selector) => selector.includes('data-act="lb-close"') ? close : null,
  };
  const document = { activeElement: opener };
  const context = {
    S: { lb: null },
    document,
    $: (selector) => selector === "#lightbox .lb-close" ? close : preview,
    esc: String,
    fmtDate: () => "",
    syncLock() {},
    exportImageUrl: () => "/export-image/panel.png",
  };
  vm.runInNewContext(source.slice(source.indexOf("function openLightbox("),
    source.indexOf("/* story routing")), context);

  const images = [{ file: "panel.png", w: 640, h: 480, lettered: true }];
  context.openLightbox(images, 0, null, true, opener);
  assert.equal(preview.hidden, false);
  assert.match(preview.innerHTML, /src="\/export-image\/panel\.png"/);
  assert.equal(document.activeElement, close);
  context.closeLightbox();
  assert.equal(preview.hidden, true);
  assert.equal(document.activeElement, opener);
});
