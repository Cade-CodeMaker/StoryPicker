"use strict";

let letteringStyleClipboard = null;

async function openLetteringEditor(base, scope, stillSelected) {
  const dialog = document.getElementById("lettering-editor");
  if (dialog.open) return;
  const endpoint = `${base}/lettering`;
  const { image, code } = scope;
  const imageMode = !!image;
  const target = imageMode ? { file: image.file } : { code };
  const saved = await api(`${endpoint}?${new URLSearchParams(target)}`);
  if (dialog.open || !stillSelected()) return;

  dialog.classList.toggle("shot-dialogue-editor", !imageMode);
  dialog.innerHTML = `
    <header class="lettering-head">
      <div><h2 id="lettering-title">${imageMode ? "编辑对白与排版" : "编辑镜头对白"}</h2>
        <div class="lettering-file"></div>
        <div class="lettering-file lettering-draft-status" role="status"></div>
      </div>
      <div class="lettering-actions">
        <button type="button" class="btn tiny ghost" data-lettering="undo" disabled>撤销</button>
        <button type="button" class="btn tiny ghost" data-lettering="redo" disabled>重做</button>
        <button type="button" class="btn ghost" data-lettering="close">关闭</button>
        <button type="button" class="btn primary" data-lettering="save" disabled>保存对白</button>
      </div>
    </header>
    <div class="lettering-workspace">
      <div class="lettering-stage">
        <div class="lettering-picture">
          <img draggable="false" alt="嵌字预览">
          <div class="lettering-overlay"></div>
        </div>
      </div>
      <fieldset class="lettering-controls">
        <div class="lettering-actions">
          <button type="button" class="btn tiny" data-lettering="add">添加对白</button>
          <button type="button" class="btn tiny ghost lettering-image-option" data-lettering="zoom">原图尺寸</button>
          <label><input type="checkbox" data-lettering-field="clean"> 查看成图</label>
        </div>
        <p class="lettering-hint">${imageMode
          ? "对白文本和顺序保存到镜头，字体、字号和位置保存到当前图片。"
          : "这里的对白会用于本镜头的所有候选图。"}</p>
        <div class="lettering-list" aria-label="对白顺序"></div>
        <div class="lettering-fields" hidden>
          <label>对白<textarea class="input" data-lettering-field="text" rows="5" maxlength="2000"></textarea></label>
          <div class="lettering-pair">
            <label>字体<select class="select" data-lettering-field="fontId"></select></label>
            <label>字号（原图 px）<input class="input" type="number" min="8" max="512" step="1" required data-lettering-field="fontSizePx"></label>
          </div>
          <div class="lettering-pair">
            <label>样式<select class="select" data-lettering-field="style">
              <option value="rounded">圆角气泡</option><option value="text-only">纯文字</option>
            </select></label>
            <label class="lettering-tail-label"><input type="checkbox" data-lettering-field="tail"> 显示尾巴</label>
          </div>
          <div class="lettering-actions">
            <button type="button" class="btn tiny ghost lettering-image-option" data-lettering="copy-style">复制字体与样式</button>
            <button type="button" class="btn tiny ghost lettering-image-option" data-lettering="paste-style">应用样式</button>
            <button type="button" class="btn tiny ghost" data-lettering="up">上移</button>
            <button type="button" class="btn tiny ghost" data-lettering="down">下移</button>
            <button type="button" class="btn tiny ghost" data-lettering="remove">从镜头删除本段</button>
          </div>
          <p class="lettering-hint">拖动定位框或右下角来调位置和大小。拖动圆点来调整尾尖。选中控件后也可用方向键微调。</p>
        </div>
        <p class="lettering-status" role="status"></p>
        <p class="lettering-status warning lettering-save-error" role="alert"></p>
        <button type="button" class="btn tiny ghost" data-lettering="discard" hidden>放弃草稿</button>
      </fieldset>
    </div>`;

  const find = (selector) => dialog.querySelector(selector);
  const action = (name) => find(`[data-lettering="${name}"]`);
  const field = (name) => find(`[data-lettering-field="${name}"]`);
  const stage = find(".lettering-stage");
  const picture = find(".lettering-picture");
  const overlay = find(".lettering-overlay");
  const previewImage = find(".lettering-picture img");
  const list = find(".lettering-list");
  const controls = find(".lettering-controls");
  const status = find(".lettering-status");
  const saveError = find(".lettering-save-error");
  const clamp = (value, low, high) => Math.max(low, Math.min(high, value));
  const draftKey = [base, "dialogue", target];
  const savedSnapshot = JSON.stringify(saved.items);
  const recovered = readDraft(draftKey, saved.revision);
  let items = recovered || saved.items;
  let snapshot = JSON.stringify(items);
  let committed = savedSnapshot;
  const undo = recovered ? [savedSnapshot] : [];
  const redo = [];
  let editGroup = null;
  let lastEdit = 0;
  let fullSize = false;
  let revision = saved.revision;
  let selectedId = items.find((item) => item.id === scope.itemId)?.id || items[0]?.id;
  let width = image?.w || 0;
  let height = image?.h || 0;
  let dirty = snapshot !== committed;
  let draftStored = Boolean(recovered);
  let saving = false;
  let closed = false;
  let timer;
  let previewVersion = 0;
  let previewBusy = false;
  let previewQueued = false;
  let drag = null;
  let overflow = [];
  const selected = () => items.find((item) => item.id === selectedId);
  const report = (message, warning = false) => {
    status.textContent = message;
    status.classList.toggle("warning", warning);
  };

  const resizeObserver = new ResizeObserver(fitPicture);
  const events = new AbortController();
  const listen = { signal: events.signal };
  const originalUrl = imageMode ? `${base}/image/${enc(image.file)}` : "";

  function fitPicture() {
    if (!width || !height) return;
    const scale = fullSize ? 1 : Math.min(stage.clientWidth / width, stage.clientHeight / height, 1);
    picture.style.width = `${width * scale}px`;
    picture.style.height = `${height * scale}px`;
  }

  function renderList() {
    list.replaceChildren();
    for (const [index, item] of items.entries()) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "lettering-row";
      button.dataset.lettering = "select";
      button.dataset.id = item.id;
      button.setAttribute("aria-pressed", String(item.id === selectedId));
      button.textContent = `${index + 1}. ${item.text.trim() || "空白对白"}${overflow.includes(item.id) ? " ⚠" : ""}`;
      list.append(button);
    }
  }

  function renderOverlay(focusKind) {
    overlay.replaceChildren();
    const addHandle = (item, kind, label, x, y, w, h) => {
      const handle = document.createElement("button");
      handle.type = "button";
      handle.className = `lettering-handle ${kind}`;
      handle.dataset.kind = kind;
      handle.dataset.id = item.id;
      handle.setAttribute("aria-label", label);
      handle.style.left = `${x * 100}%`;
      handle.style.top = `${y * 100}%`;
      if (kind === "box") {
        handle.style.width = `${w * 100}%`;
        handle.style.height = `${h * 100}%`;
        handle.classList.toggle("active", item.id === selectedId);
        handle.classList.toggle("overflow", overflow.includes(item.id));
      }
      overlay.append(handle);
      if (kind === focusKind && item.id === selectedId) handle.focus({ preventScroll: true });
    };
    for (const [index, item] of items.entries()) {
      const { x, y, w, h } = item.box;
      addHandle(item, "box", `移动第 ${index + 1} 段对白`, x, y, w, h);
    }
    const item = selected();
    if (item) {
      const { x, y, w, h } = item.box;
      addHandle(item, "resize", "调整对白框大小", x + w, y + h);
      if (item.tail) addHandle(item, "tip", "调整尾尖位置", item.tail.x, item.tail.y);
    }
  }

  function renderSelection(focusKind) {
    const item = selected();
    find(".lettering-fields").hidden = !item;
    renderList();
    if (imageMode) renderOverlay(focusKind);
    if (!item) return;
    field("text").value = item.text;
    action("up").disabled = items[0] === item;
    action("down").disabled = items.at(-1) === item;
    action("paste-style").disabled = !letteringStyleClipboard;
    if (!imageMode) return;
    const fonts = saved.fonts.map(({ id, label }) => new Option(label, id));
    if (!saved.fonts.some(({ id }) => id === item.fontId)) {
      fonts.push(new Option(`缺少字体（${item.fontId}）`, item.fontId));
    }
    field("fontId").replaceChildren(...fonts);
    field("fontId").value = item.fontId;
    field("fontSizePx").value = item.fontSizePx;
    field("style").value = item.style;
    field("tail").disabled = item.style !== "rounded";
    field("tail").checked = !!item.tail;
  }

  function schedulePreview() {
    if (!imageMode) return;
    previewVersion++;
    clearTimeout(timer);
    timer = setTimeout(updatePreview, 200);
  }

  async function updatePreview() {
    if (closed) return;
    if (previewBusy) {
      previewQueued = true;
      return;
    }
    if (!items.some((item) => item.text.trim())) {
      previewImage.src = originalUrl;
      overflow = [];
      renderList();
      renderOverlay();
      report(items.length && !saved.fonts.length ? "服务器没有可用的中文字体。" : "");
      return;
    }
    previewBusy = true;
    const version = previewVersion;
    try {
      const result = await post(`${endpoint}/preview`, { file: image.file, items, full_size: fullSize });
      if (closed || version !== previewVersion) return;
      width = result.width;
      height = result.height;
      fitPicture();
      previewImage.src = `data:image/png;base64,${result.png}`;
      overflow = result.overflow;
      const focus = document.activeElement?.dataset.kind;
      renderList();
      renderOverlay(focus);
      const positions = items.flatMap((item, i) => overflow.includes(item.id) ? [i + 1] : []);
      report(positions.length ? `第 ${positions.join("、")} 段对白超出文字区，调整后可导出。` : "",
             positions.length > 0);
    } catch (error) {
      if (!closed && version === previewVersion) report(`预览失败：${error.message}`, true);
    } finally {
      previewBusy = false;
      if (previewQueued && !closed) {
        previewQueued = false;
        clearTimeout(timer);
        updatePreview();
      }
    }
  }

  function refreshDraftState() {
    dirty = snapshot !== committed;
    draftStored = writeDraft(draftKey, revision, dirty ? items : null);
    find(".lettering-draft-status").textContent = dirty ? draftLabel(true, draftStored) : "";
    saveError.textContent = "";
    action("save").textContent = "保存对白";
    action("save").disabled = !dirty;
    action("discard").hidden = !dirty;
    action("undo").disabled = !undo.length;
    action("redo").disabled = !redo.length;
    action("add").disabled = items.length >= 80;
    schedulePreview();
  }

  function changed(group = null) {
    const next = JSON.stringify(items);
    if (next === snapshot) return;
    const now = Date.now();
    if (!group || group !== editGroup || now - lastEdit > 750) {
      undo.push(snapshot);
      if (undo.length > 50) undo.shift();
    }
    redo.length = 0;
    snapshot = next;
    editGroup = group;
    lastEdit = now;
    refreshDraftState();
  }

  function restoreHistory(from, to) {
    if (!from.length || saving || drag) return;
    to.push(snapshot);
    snapshot = from.pop();
    items = JSON.parse(snapshot);
    if (!selected()) selectedId = items[0]?.id;
    editGroup = null;
    renderSelection();
    refreshDraftState();
  }

  function addDialogue() {
    if (items.length >= 80) return;
    const item = { id: crypto.randomUUID(), text: "" };
    if (imageMode) {
      const slot = items.length % 10;
      Object.assign(item, {
        fontId: saved.fonts[0]?.id || "sans",
        fontSizePx: clamp(Math.round(Math.min(width || 1024, height || 1024) * .035), 8, 512),
        box: { x: .05 + Math.floor(slot / 5) * .47, y: .04 + (slot % 5) * .19, w: .43, h: .17 },
        style: "rounded", tail: null,
      });
    }
    items.push(item);
    selectedId = item.id;
    changed();
    renderSelection();
    if (overlay.hidden) {
      overlay.hidden = false;
      field("clean").checked = false;
    }
    field("text").focus();
  }

  async function save() {
    if (!dirty || saving || drag) return;
    if (imageMode && selected() && !field("fontSizePx").reportValidity()) return;
    const empty = items.find((item) => !item.text.trim());
    if (empty) {
      selectedId = empty.id;
      renderSelection();
      saveError.textContent = "请填写或删除空白对白。";
      field("text").focus();
      return;
    }
    saving = true;
    saveError.textContent = "";
    controls.disabled = true;
    action("save").disabled = true;
    try {
      const result = await post(endpoint, { ...target, items, revision });
      revision = result.revision;
      dirty = false;
      committed = snapshot;
      editGroup = null;
      writeDraft(draftKey, revision, null);
      find(".lettering-draft-status").textContent = "";
      action("save").textContent = "已保存";
      action("discard").hidden = true;
      scope.onSave?.();
    } catch (error) {
      saveError.textContent = error.message;
    } finally {
      saving = false;
      controls.disabled = false;
      action("save").disabled = !dirty;
    }
  }

  function close() {
    if (saving) return;
    if (dirty && !draftStored && !window.confirm("本机草稿保存失败，仍要关闭编辑器？")) return;
    dialog.close();
  }

  function shiftGeometry(item, kind, start, dx, dy) {
    if (kind === "tip") {
      item.tail = { x: clamp(start.x + dx, 0, 1), y: clamp(start.y + dy, 0, 1) };
    } else if (kind === "resize") {
      item.box.w = clamp(start.w + dx, Math.min(.02, 1 - start.x), 1 - start.x);
      item.box.h = clamp(start.h + dy, Math.min(.02, 1 - start.y), 1 - start.y);
    } else {
      item.box.x = clamp(start.x + dx, 0, 1 - start.w);
      item.box.y = clamp(start.y + dy, 0, 1 - start.h);
    }
  }

  dialog.addEventListener("click", (event) => {
    const button = event.target.closest("[data-lettering]");
    if (!button || button.disabled || saving) return;
    const item = selected();
    const index = items.indexOf(item);
    switch (button.dataset.lettering) {
      case "close": close(); return;
      case "discard":
        if (window.confirm("放弃本机对白草稿？")) {
          writeDraft(draftKey, revision, null);
          dialog.close();
        }
        return;
      case "save": save(); return;
      case "add": addDialogue(); return;
      case "undo": restoreHistory(undo, redo); return;
      case "redo": restoreHistory(redo, undo); return;
      case "zoom":
        fullSize = !fullSize;
        stage.classList.toggle("actual-size", fullSize);
        button.textContent = fullSize ? "适应窗口" : "原图尺寸";
        fitPicture();
        schedulePreview();
        return;
      case "copy-style":
        letteringStyleClipboard = { fontId: item.fontId, fontSizePx: item.fontSizePx, style: item.style };
        action("paste-style").disabled = false;
        report("已复制字体、字号和气泡样式");
        return;
      case "paste-style":
        Object.assign(item, letteringStyleClipboard);
        if (item.style === "text-only") item.tail = null;
        break;
      case "select":
        selectedId = button.dataset.id;
        renderSelection();
        list.children[items.findIndex((entry) => entry.id === selectedId)]?.focus();
        return;
      case "remove":
        items.splice(index, 1);
        selectedId = items[Math.min(index, items.length - 1)]?.id;
        break;
      case "up": [items[index - 1], items[index]] = [item, items[index - 1]]; break;
      case "down": [items[index + 1], items[index]] = [item, items[index + 1]]; break;
      default: return;
    }
    changed();
    renderSelection();
  }, listen);

  dialog.addEventListener("input", (event) => {
    const target = event.target;
    const key = target.dataset.letteringField;
    if (key === "clean") {
      overlay.hidden = target.checked;
      return;
    }
    const item = selected();
    if (!item || !key || saving || !target.validity.valid) return;
    if (key === "fontSizePx") {
      if (!Number.isInteger(target.valueAsNumber)) return;
      item.fontSizePx = target.valueAsNumber;
    } else if (key === "tail") {
      const { x, y, w, h } = item.box;
      item.tail = target.checked
        ? { x: x + w * .72, y: y + h < .9 ? y + h + .08 : Math.max(0, y - .08) }
        : null;
      renderOverlay();
    } else {
      item[key] = target.value;
      if (key === "style") {
        if (item.style === "text-only") item.tail = null;
        field("tail").checked = !!item.tail;
        field("tail").disabled = item.style !== "rounded";
        renderOverlay();
      }
      if (key === "text") renderList();
    }
    changed(key === "text" ? `${item.id}:text` : null);
  }, listen);

  picture.addEventListener("pointerdown", (event) => {
    const handle = event.target.closest("[data-kind]");
    if (!handle || event.button !== 0 || saving || drag) return;
    event.preventDefault();
    selectedId = handle.dataset.id;
    const item = selected();
    const kind = handle.dataset.kind;
    const bounds = picture.getBoundingClientRect();
    drag = { pointer: event.pointerId, kind, x: event.clientX, y: event.clientY,
             width: bounds.width, height: bounds.height,
             start: { ...(kind === "tip" ? item.tail : item.box) }, moved: false };
    picture.setPointerCapture(event.pointerId);
    renderSelection();
  }, listen);

  picture.addEventListener("pointermove", (event) => {
    if (!drag || drag.pointer !== event.pointerId) return;
    const dx = (event.clientX - drag.x) / drag.width;
    const dy = (event.clientY - drag.y) / drag.height;
    if (!dx && !dy && !drag.moved) return;
    drag.moved = true;
    shiftGeometry(selected(), drag.kind, drag.start, dx, dy);
    renderOverlay();
  }, listen);

  picture.addEventListener("lostpointercapture", (event) => {
    if (!drag || drag.pointer !== event.pointerId) return;
    if (drag.moved) changed();
    const kind = drag.kind;
    drag = null;
    renderOverlay(kind);
  }, listen);

  dialog.addEventListener("keydown", (event) => {
    const shortcut = event.ctrlKey || event.metaKey;
    const key = event.key.toLowerCase();
    if (shortcut && (key === "s" || key === "enter")) {
      event.preventDefault();
      save();
      return;
    }
    if (shortcut && (key === "z" || key === "y")) {
      event.preventDefault();
      const forward = key === "y" || event.shiftKey;
      restoreHistory(forward ? redo : undo, forward ? undo : redo);
      return;
    }
    const { kind, id } = event.target.dataset;
    if (!kind || saving) return;
    const direction = { ArrowLeft: [-1, 0], ArrowRight: [1, 0],
                        ArrowUp: [0, -1], ArrowDown: [0, 1] }[event.key];
    if (!direction) return;
    event.preventDefault();
    selectedId = id;
    const item = selected();
    const step = event.shiftKey ? .02 : .004;
    shiftGeometry(item, kind, { ...(kind === "tip" ? item.tail : item.box) },
                  direction[0] * step, direction[1] * step);
    changed();
    renderSelection(kind);
  }, listen);

  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    close();
  }, listen);
  window.addEventListener("beforeunload", (event) => {
    if (dirty && !draftStored) event.preventDefault();
  }, listen);
  dialog.addEventListener("close", () => {
    closed = true;
    events.abort();
    resizeObserver.disconnect();
    clearTimeout(timer);
  }, listen);
  previewImage.addEventListener("load", () => {
    if (previewImage.getAttribute("src") === originalUrl) {
      width = previewImage.naturalWidth;
      height = previewImage.naturalHeight;
      fitPicture();
    }
  }, listen);
  previewImage.addEventListener("error", () => report("无法加载图片预览。", true), listen);

  const shotTitle = `${saved.label} · ${saved.title}`;
  find(".lettering-file").textContent = imageMode ? `${shotTitle} · ${image.file}` : shotTitle;
  action("add").disabled = items.length >= 80;
  renderSelection();
  if (dirty) {
    refreshDraftState();
    saveError.textContent = "已恢复本机草稿";
  }
  dialog.showModal();
  if (imageMode) {
    previewImage.src = originalUrl;
    resizeObserver.observe(stage);
    fitPicture();
    if (items.length) schedulePreview();
    else if (!saved.fonts.length) report("服务器没有可用的中文字体。", true);
  }
}
