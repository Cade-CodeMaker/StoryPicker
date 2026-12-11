"use strict";

const TABS = ["shots", "tray", "anchors", "export", "knowledge"];
const TABS_STORE = "story-picker-tabs-v1";
const COMFY_PROFILE_STORE = "story-picker-comfy-profile";
const SIZE_PRESETS = [
  [1024, 512],
  [512, 1024],
  [1024, 1024],
  [1024, 1536],
  [1536, 1024],
];

const S = {
  lib: null,
  storyId: null,
  state: null,
  tab: "shots",
  selectedCode: null,
  query: "",
  onlyUnpicked: false,
  trayQuery: "",
  promptMode: {},
  expanded: false,
  lb: null,
  editing: null,
  saving: false,
  dialog: null,
  manager: null,
  copy: null,
  anchors: null,
  anchorSel: null,
  anchorEditing: null,
  anchorSaving: false,
  anchorQuery: "",
  exportInfo: null,
  knowledge: null,
  knowFile: null,
  jobs: [],
  jobTimer: null,
  comfy: null,
  comfyProfile: "",
  tabs: [],
  tabRoutes: {},
  sizePicker: null,
  selectedCodes: new Set(),
  batchNotified: new Set(),
};

const $ = (sel, root = document) => root.querySelector(sel);

const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));

const enc = encodeURIComponent;

function shortPath(p) {
  if (!p) return "";
  const parts = String(p).split(/[\\/]/).filter(Boolean);
  return parts.slice(-2).join("\\");
}

function fmtDate(ts) {
  if (!ts) return "";
  const d = new Date(ts * 1000);
  const p = (n) => String(n).padStart(2, "0");
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function statusClass(s) {
  if (!s) return "";
  if (s.includes("已采用")) return "ok";
  if (s.includes("已废弃")) return "bad";
  return "";
}

function storyBase(sid = S.storyId) {
  return `/api/stories/${enc(sid)}`;
}

async function api(path, opts = {}) {
  const { method = "GET", body } = opts;
  const init = { method };
  if (body !== undefined) {
    init.headers = { "Content-Type": "application/json" };
    init.body = JSON.stringify(body);
  }
  const r = await fetch(path, init);
  let data = null;
  try { data = await r.json(); } catch (_) { /* ignore */ }
  if (!r.ok) throw new Error((data && data.error) || `HTTP ${r.status}`);
  return data;
}

const post = (path, body = {}) => api(path, { method: "POST", body });
const patch = (path, body = {}) => api(path, { method: "PATCH", body });
const del = (path) => api(path, { method: "DELETE" });

const ACTIVE_JOB = new Set(["queued", "running", "fetching"]);
const isActiveJob = (j) => !!j && ACTIVE_JOB.has(j.status);
const activeJob = (code) => (S.jobs || []).find((j) => j.code === code && isActiveJob(j));
const activeJobsText = (code) => {
  const jobs = (S.jobs || []).filter((j) => j.code === code && isActiveJob(j));
  return jobs.length ? `${jobStatusText(jobs[0])}${jobs.length > 1 ? ` · 共 ${jobs.length} 个任务` : ""}` : "";
};

function jobStatusText(job) {
  const label = { queued: "排队中", running: "运行中", fetching: "取图中" }[job.status] || job.status;
  const secs = Math.round(job.elapsed || 0);
  const prof = job.profile_label ? ` · ${job.profile_label}` : "";
  return `${label} · ${secs}s${prof}`;
}

let toastTimer = null;
function toast(msg, kind = "ok") {
  const el = $("#toast");
  el.textContent = msg;
  el.className = `toast ${kind}`;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 3600);
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast("已复制");
    return;
  } catch (_) {
    // 剪贴板 API 不可用或被拒绝时，尝试兼容旧浏览器。
  }
  const ta = document.createElement("textarea");
  try {
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    if (!document.execCommand("copy")) throw new Error("copy failed");
    toast("已复制");
  } catch (_) {
    toast("复制失败，请手动选择并复制提示词", "warn");
  } finally {
    ta.remove();
  }
}

function syncLock() {
  document.body.classList.toggle("lock", !!(S.dialog || S.manager || S.copy || S.lb));
}

/* ------------------------------------------------------------------ */
/* 故事标签页                                                          */
/* ------------------------------------------------------------------ */

function storyById(id) {
  return ((S.lib && S.lib.stories) || []).find((s) => s.id === id) || null;
}

function loadTabsState() {
  try {
    const data = JSON.parse(sessionStorage.getItem(TABS_STORE) || "null");
    return data && typeof data === "object" ? data : null;
  } catch (_) {
    return null;
  }
}

function persistTabs() {
  try {
    sessionStorage.setItem(TABS_STORE, JSON.stringify({
      tabs: S.tabs,
      routes: S.tabRoutes,
      active: S.storyId,
    }));
  } catch (_) { /* sessionStorage 不可用时忽略 */ }
}

function routeRest() {
  if (S.tab === "shots") return S.selectedCode || "";
  if (S.tab === "anchors") return S.anchorSel != null ? String(S.anchorSel) : "";
  if (S.tab === "knowledge") return (S.knowFile && S.knowFile.path) || "";
  return "";
}

function captureTabRoute(sid = S.storyId) {
  if (!sid || !S.state) return;
  const prev = S.tabRoutes[sid] || {};
  const view = $("#view");
  S.tabRoutes[sid] = {
    story: sid,
    tab: S.tab,
    rest: routeRest(),
    query: S.query,
    onlyUnpicked: S.onlyUnpicked,
    trayQuery: S.trayQuery,
    promptMode: { ...S.promptMode },
    expanded: S.expanded,
    scrollTop: view ? view.scrollTop : (prev.scrollTop || 0),
  };
}

function renderStoryTabs() {
  const el = $("#story-tabs");
  if (!el || !S.lib) return;
  const valid = new Set((S.lib.stories || []).map((s) => s.id));
  S.tabs = (S.tabs || []).filter((id) => valid.has(id));
  if (S.storyId && valid.has(S.storyId) && !S.tabs.includes(S.storyId)) {
    S.tabs.push(S.storyId);
  }
  el.innerHTML = S.tabs.length
    ? S.tabs.map((id) => {
        const s = storyById(id);
        const active = id === S.storyId;
        const count = active && S.state && S.state.stats ? S.state.stats.shots : (s ? s.shots : 0);
        return `
          <button class="story-tab ${active ? "active" : ""}" data-act="story-tab"
                  data-story="${esc(id)}" role="tab" aria-selected="${active}"
                  title="${esc((s && s.title) || id)}">
            <span class="tab-title">${esc((s && s.title) || id)}</span>
            <span class="tab-count">${count}</span>
            <span class="tab-close" data-act="close-story-tab" data-story="${esc(id)}"
                  title="关闭标签页" aria-label="关闭标签页">×</span>
          </button>`;
      }).join("")
    : `<span class="story-tabs-empty">从上方选择一个故事打开标签页</span>`;
  const activeEl = el.querySelector(".story-tab.active");
  if (activeEl) {
    const box = el.getBoundingClientRect();
    const tab = activeEl.getBoundingClientRect();
    if (tab.left < box.left || tab.right > box.right) {
      activeEl.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  }
}

async function closeStoryTab(sid) {
  const idx = S.tabs.indexOf(sid);
  if (idx < 0) return;
  if (S.tabs.length <= 1) {
    toast("至少保留一个标签页", "warn");
    return;
  }
  const closingActive = sid === S.storyId;
  if (closingActive && !(await leaveAllEdits())) return;
  if (closingActive) captureTabRoute(sid);
  S.tabs.splice(idx, 1);
  delete S.tabRoutes[sid];
  closeSizePicker();
  persistTabs();
  if (!closingActive) {
    renderStoryTabs();
    renderStorySelect();
    return;
  }
  const next = S.tabs[Math.max(0, idx - 1)] || S.tabs[0];
  S.storyId = null;
  S.state = null;
  await switchStory(next);
}

/* ------------------------------------------------------------------ */
/* 本次生图尺寸                                                        */
/* ------------------------------------------------------------------ */

function parseSizeText(text) {
  const m = String(text || "").match(/(\d+)\s*[×xX*]\s*(\d+)/);
  return m ? [Number(m[1]), Number(m[2])] : null;
}

function validGenSize(size) {
  return !!size && size[0] >= 8 && size[1] >= 8 &&
    size[0] <= 8192 && size[1] <= 8192 &&
    size[0] % 8 === 0 && size[1] % 8 === 0;
}

function closeSizePicker() {
  S.sizePicker = null;
  const el = $("#size-pop");
  if (el) {
    el.hidden = true;
    el.innerHTML = "";
  }
}

function openSizePicker(code, anchor) {
  if (!anchor) return;
  const r = anchor.getBoundingClientRect();
  S.sizePicker = {
    code,
    rect: { left: r.left, right: r.right, top: r.top, bottom: r.bottom },
  };
  renderSizePicker();
  const input = $("#size-custom-input");
  if (input) {
    input.focus();
    input.select();
  }
}

function renderSizePicker() {
  const el = $("#size-pop");
  if (!el) return;
  const p = S.sizePicker;
  if (!p || !S.state) {
    el.hidden = true;
    el.innerHTML = "";
    return;
  }
  const shot = S.state.shots.find((s) => s.code === p.code);
  if (!shot || shot.is_layout) {
    closeSizePicker();
    return;
  }
  const ledger = parseSizeText(shot.size);
  const menuW = 320;
  const menuH = 310;
  const left = Math.max(12, Math.min(p.rect.right - menuW, window.innerWidth - menuW - 12));
  let top = p.rect.bottom + 8;
  if (top + menuH > window.innerHeight - 12) {
    top = Math.max(12, p.rect.top - menuH - 8);
  }
  const customValue = ledger ? `${ledger[0]}×${ledger[1]}` : "";
  el.innerHTML = `
    <div class="size-backdrop" data-act="gen-size-close"></div>
    <div class="size-menu" role="dialog" aria-label="选择本次生图尺寸"
         style="left:${left}px;top:${top}px;width:${menuW}px">
      <div class="size-menu-head">
        <b>本次生图尺寸</b>
        <span>台账 ${esc(shot.size || "未设置")}</span>
      </div>
      <div class="size-grid">
        ${SIZE_PRESETS.map(([w, h]) => {
          const on = ledger && ledger[0] === w && ledger[1] === h;
          return `<button class="size-opt ${on ? "on" : ""}" data-act="gen-size"
                          data-code="${esc(p.code)}" data-w="${w}" data-h="${h}"
                          title="${on ? "台账尺寸" : ""}">${w}×${h}</button>`;
        }).join("")}
      </div>
      <div class="size-custom">
        <input id="size-custom-input" class="input" value="${esc(customValue)}"
               placeholder="宽×高，如 1280×720" spellcheck="false" autocomplete="off">
        <button class="btn tiny primary" data-act="gen-size-custom" data-code="${esc(p.code)}">生成</button>
      </div>
      <div class="size-menu-foot">
        <span>只影响本次生图，台账尺寸不变</span>
        <button class="btn tiny ghost" data-act="gen-size-close">取消</button>
      </div>
    </div>`;
  el.hidden = false;
}

/* ------------------------------------------------------------------ */
/* ComfyUI 生图任务                                                    */
/* ------------------------------------------------------------------ */

function comfyProfiles() {
  return (S.comfy && Array.isArray(S.comfy.profiles)) ? S.comfy.profiles : [];
}

function loadSavedComfyProfile() {
  try {
    return localStorage.getItem(COMFY_PROFILE_STORE) || "";
  } catch (_) {
    return "";
  }
}

function saveComfyProfile(id) {
  try { localStorage.setItem(COMFY_PROFILE_STORE, id); } catch (_) { /* ignore */ }
}

function normalizeComfyProfile() {
  const profiles = comfyProfiles();
  if (!profiles.length) {
    S.comfyProfile = "";
    return;
  }
  const saved = S.comfyProfile || loadSavedComfyProfile();
  const found =
    profiles.find((p) => p.id === saved && p.configured) ||
    profiles.find((p) => p.default && p.configured) ||
    profiles.find((p) => p.configured) ||
    profiles[0];
  S.comfyProfile = found ? found.id : "";
}

function currentComfyProfile() {
  return comfyProfiles().find((p) => p.id === S.comfyProfile) || null;
}

function renderComfyProfileSelect() {
  const wrap = $("#comfy-switch");
  const sel = $("#comfy-profile");
  if (!wrap || !sel) return;
  const profiles = comfyProfiles();
  if (!profiles.length) {
    wrap.hidden = true;
    sel.innerHTML = "";
    return;
  }
  wrap.hidden = false;
  sel.innerHTML = profiles.map((p) => `
    <option value="${esc(p.id)}" ${p.id === S.comfyProfile ? "selected" : ""}
            ${p.configured ? "" : "disabled"}>
      ${esc(p.label)}${p.configured ? "" : "（未配置）"}
    </option>`).join("");
  sel.value = S.comfyProfile;
}

function comfyPort() {
  if (!S.comfy?.url) return "";
  try {
    const url = new URL(S.comfy.url);
    return url.port || (url.protocol === "https:" ? "443" : "80");
  } catch (_) {
    return "";
  }
}

function renderComfyConnection() {
  const button = $("#comfy-connection");
  const port = comfyPort();
  const status = S.comfy?.online ? "在线" : "离线";
  button.textContent = port ? `ComfyUI ${port} · ${status}` : "ComfyUI 端口";
  button.classList.toggle("online", !!S.comfy?.online);
  button.classList.toggle("offline", !!S.comfy && !S.comfy.online);
  button.title = S.comfy?.health_error || S.comfy?.url || "修改 ComfyUI 端口";
  normalizeComfyProfile();
  renderComfyProfileSelect();
}

async function refreshComfy() {
  const previous = S.comfy;
  const info = await api("/api/comfy").catch(() => null);
  if (S.comfy !== previous) return;
  S.comfy = info;
  renderComfyConnection();
}

async function editComfyPort(button) {
  const result = await showDialog({
    title: "ComfyUI 端口",
    okText: "保存并检测",
    form: true,
    body: `<form id="comfy-port-form" class="structure-fields">
      <label>端口号<input class="input" type="number" name="port" min="1" max="65535"
        step="1" inputmode="numeric" placeholder="8188" value="${esc(comfyPort())}" required autofocus></label>
    </form>`,
  });
  if (!result) {
    button.focus();
    return;
  }

  button.disabled = true;
  button.textContent = "正在检测 ComfyUI…";
  try {
    S.comfy = await patch("/api/comfy", { port: Number(result.port) });
    if (S.comfy.online) {
      toast("ComfyUI 已连接");
    } else {
      toast(`端口已保存，ComfyUI 离线${S.comfy.health_error ? " · " + S.comfy.health_error : ""}`, "warn");
    }
  } finally {
    button.disabled = false;
    renderComfyConnection();
    button.focus();
  }
}

async function loadJobs() {
  if (!S.storyId) { S.jobs = []; return; }
  try {
    const data = await api(`${storyBase()}/jobs`);
    S.jobs = data.jobs || [];
  } catch (_) {
    S.jobs = [];
  }
  if (S.jobs.some(isActiveJob)) startJobPolling();
}

function startJobPolling() {
  if (S.jobTimer) return;
  S.jobTimer = setInterval(pollJobs, 1500);
}

function stopJobPolling() {
  if (S.jobTimer) {
    clearInterval(S.jobTimer);
    S.jobTimer = null;
  }
}

function renderJobStatusOnly() {
  const btn = document.querySelector('#view [data-act="generate"]');
  if (!btn) return;
  const code = btn.dataset.code;
  const job = activeJob(code);
  const editing = S.editing && S.editing.code === code;
  btn.disabled = !!editing;
  btn.textContent = editing ? "先保存提示词" : "开始生图";
  document.querySelectorAll(`#view [data-act="gen-size-open"][data-code="${code}"]`)
    .forEach((el) => { el.disabled = !!editing; });
  const st = document.querySelector(`[data-gen-state="${code}"]`);
  if (st) {
    st.textContent = activeJobsText(code);
    st.className = `gen-state${job ? " run" : ""}`;
  }
}

async function pollJobs() {
  const sid = S.storyId;
  if (!sid) { stopJobPolling(); return; }
  try {
    const data = await api(`${storyBase(sid)}/jobs`);
    if (sid !== S.storyId) return;
    const old = new Map((S.jobs || []).map((j) => [j.id, j]));
    S.jobs = data.jobs || [];
    renderShotJobDots();
    let changed = false;
    const batchIds = new Set();
    for (const j of S.jobs) {
      const prev = old.get(j.id);
      if (!prev) continue;
      if (j.status === "done" && prev.status !== "done") {
        changed = true;
        if (j.batch_id) {
          batchIds.add(j.batch_id);
        } else {
          toast(`${j.code} 生成完成${j.files && j.files.length ? ` · ${j.files.length} 张` : ""}`);
          if (j.warning) toast(j.warning, "warn");
        }
      } else if (j.status === "error" && prev.status !== "error") {
        if (j.batch_id) {
          batchIds.add(j.batch_id);
        } else {
          toast(`${j.code} 生成失败：${j.error || "未知错误"}`, "err");
          refreshComfy().then(renderJobStatusOnly);
        }
      }
    }
    for (const batchId of batchIds) {
      const jobs = S.jobs.filter((j) => j.batch_id === batchId);
      if (!jobs.length || jobs.some((j) => ACTIVE_JOB.has(j.status))) continue;
      if (S.batchNotified.has(batchId)) continue;
      S.batchNotified.add(batchId);
      const done = jobs.filter((j) => j.status === "done").length;
      const errors = jobs.filter((j) => j.status === "error");
      const firstError = errors[0];
      const detail = firstError ? `；${firstError.code}: ${firstError.error || "失败"}` : "";
      toast(
        `批量生成完成：${done} 成功${errors.length ? ` / ${errors.length} 失败${detail}` : ""}`,
        errors.length ? "warn" : "ok"
      );
      const warned = jobs.find((j) => j.warning);
      if (warned) toast(warned.warning, "warn");
    }
    if (changed) {
      try { S.state = await api(`${storyBase(sid)}/state`); } catch (_) { /* ignore */ }
      if (sid !== S.storyId) return;
      if (S.tab === "shots" && !S.editing) {
        const view = $("#view");
        const scroll = view ? view.scrollTop : 0;
        render();
        if (scroll) {
          requestAnimationFrame(() => {
            const v = $("#view");
            if (v) v.scrollTop = scroll;
          });
        }
      } else {
        renderJobStatusOnly();
      }
    } else {
      renderJobStatusOnly();
    }
    if (!S.jobs.some(isActiveJob)) stopJobPolling();
  } catch (_) {
    /* 服务短暂不可用时保持轮询 */
  }
}

async function doGenerate(code, size = null) {
  if (S.comfy && !S.comfy.configured) {
    toast("还没配置生图模板：先运行 python story_edit.py comfy-init --image <一张旧图>", "warn");
    return;
  }
  const profile = currentComfyProfile();
  const body = { code, count: 1 };
  if (size) {
    body.width = size[0];
    body.height = size[1];
  }
  if (profile) body.profile = profile.id;
  const btn = document.querySelector(`[data-act="generate"][data-code="${code}"]`);
  if (btn) { btn.disabled = true; btn.textContent = "提交中…"; }
  try {
    const data = await post(`${storyBase()}/generate`, body);
    if (data.job) {
      S.jobs = [data.job, ...(S.jobs || []).filter((j) => j.id !== data.job.id)];
      toast(`已提交 ${code} 到 ComfyUI${profile ? ` · ${profile.label}` : ""}`);
      startJobPolling();
      renderJobStatusOnly();
    }
  } catch (err) {
    toast(err.message || String(err), "err");
    refreshComfy().then(renderJobStatusOnly);
  }
}

/* ------------------------------------------------------------------ */
/* markdown (anchors / knowledge)                                      */
/* ------------------------------------------------------------------ */

function inlineMd(s) {
  let out = esc(s);
  out = out.replace(/`([^`]+)`/g, "<code>$1</code>");
  out = out.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  out = out.replace(/(^|[\s(])(https?:\/\/[^\s<)]+)/g,
    '$1<a href="$2" target="_blank" rel="noreferrer">$2</a>');
  return out;
}

function mdToHtml(src) {
  const lines = String(src ?? "").replace(/\r\n?/g, "\n").split("\n");
  const out = [];
  let para = [];
  let listType = null;
  let code = null;
  let quote = [];

  const flushPara = () => {
    if (para.length) { out.push(`<p>${para.map(inlineMd).join("<br>")}</p>`); para = []; }
  };
  const closeList = () => {
    if (listType) { out.push(`</${listType}>`); listType = null; }
  };
  const flushQuote = () => {
    if (quote.length) { out.push(`<blockquote>${quote.map(inlineMd).join("<br>")}</blockquote>`); quote = []; }
  };

  for (const line of lines) {
    if (code !== null) {
      if (/^\s*```/.test(line)) {
        out.push(`<pre class="md-code">${esc(code.join("\n"))}</pre>`);
        code = null;
      } else {
        code.push(line);
      }
      continue;
    }
    if (/^\s*```/.test(line)) { flushPara(); closeList(); flushQuote(); code = []; continue; }
    if (!line.trim()) { flushPara(); closeList(); flushQuote(); continue; }

    const h = line.match(/^(#{1,6})\s+(.*)$/);
    if (h) {
      flushPara(); closeList(); flushQuote();
      const lv = Math.min(h[1].length + 2, 6);
      out.push(`<h${lv}>${inlineMd(h[2])}</h${lv}>`);
      continue;
    }

    const q = line.match(/^>\s?(.*)$/);
    if (q) { flushPara(); closeList(); quote.push(q[1]); continue; }

    const ul = line.match(/^\s*[-*]\s+(.*)$/);
    const ol = line.match(/^\s*\d+\.\s+(.*)$/);
    if (ul || ol) {
      flushPara(); flushQuote();
      const type = ul ? "ul" : "ol";
      if (listType !== type) { closeList(); out.push(`<${type}>`); listType = type; }
      out.push(`<li>${inlineMd((ul || ol)[1])}</li>`);
      continue;
    }

    flushQuote();
    para.push(line);
  }
  if (code !== null) out.push(`<pre class="md-code">${esc(code.join("\n"))}</pre>`);
  flushPara(); closeList(); flushQuote();
  return out.join("\n");
}

/* ------------------------------------------------------------------ */
/* dialog                                                              */
/* ------------------------------------------------------------------ */

function renderDialog() {
  const el = $("#dialog");
  if (!el) return;
  if (!S.dialog) {
    el.hidden = true;
    el.innerHTML = "";
    syncLock();
    return;
  }
  const d = S.dialog;
  el.innerHTML = `
    <div class="dialog-backdrop" data-act="dialog-cancel"></div>
    <div class="dialog-card ${d.danger ? "danger" : ""}" role="dialog" aria-modal="true">
      <h3>${esc(d.title)}</h3>
      <div class="dialog-body">${d.body}</div>
      <div class="dialog-foot">
        <button class="btn ghost" data-act="dialog-cancel">${esc(d.cancelText || "取消")}</button>
        <button class="btn ${d.danger ? "danger" : "primary"}" data-act="dialog-ok">${esc(d.okText || "确定")}</button>
      </div>
    </div>`;
  el.hidden = false;
  syncLock();
  const focus = el.querySelector('[autofocus], [data-act="dialog-ok"]');
  if (focus) focus.focus();
}

function showDialog(opts) {
  return new Promise((resolve) => {
    S.dialog = { ...opts, resolve };
    renderDialog();
  });
}

function closeDialog(result) {
  const d = S.dialog;
  if (!d) return;
  if (result && d.form) {
    const form = $("#dialog form");
    if (!form.reportValidity()) return;
    result = Object.fromEntries(new FormData(form));
  }
  S.dialog = null;
  renderDialog();
  if (d.resolve) d.resolve(result);
}

/* ------------------------------------------------------------------ */
/* story manager                                                       */
/* ------------------------------------------------------------------ */

function openManager() {
  S.manager = { renaming: null };
  renderManager();
}

function closeManager() {
  S.manager = null;
  renderManager();
}

function renderManager() {
  const el = $("#manager");
  if (!el) return;
  if (!S.manager) {
    el.hidden = true;
    el.innerHTML = "";
    syncLock();
    return;
  }
  const stories = (S.lib && S.lib.stories) || [];
  const rows = stories.map((s) => {
    const renaming = S.manager.renaming === s.id;
    return `
      <div class="manager-row ${s.id === S.storyId ? "current" : ""}">
        <div class="manager-main">
          ${renaming
            ? `<input id="rename-input" class="input" value="${esc(s.title)}" data-id="${esc(s.id)}">`
            : `<div class="manager-title">${esc(s.title)} ${s.id === S.storyId ? '<span class="chip ok">当前</span>' : ""}</div>`}
          <div class="manager-sub">
            <code>${esc(s.id)}</code> · ${s.shots} 镜 / ${s.images} 图 / ${s.picked} 定稿 / ${s.anchors ?? 0} 锚点
          </div>
        </div>
        <div class="manager-actions">
          ${renaming
            ? `<button class="btn tiny primary" data-act="mg-rename-save" data-id="${esc(s.id)}">保存</button>
               <button class="btn tiny ghost" data-act="mg-rename-cancel">取消</button>`
            : `<button class="btn tiny ghost" data-act="mg-open" data-id="${esc(s.id)}">打开</button>
               <button class="btn tiny ghost" data-act="mg-copy" data-id="${esc(s.id)}">复制</button>
               <button class="btn tiny ghost" data-act="mg-rename" data-id="${esc(s.id)}">重命名</button>
               <button class="btn tiny danger ghost" data-act="mg-archive" data-id="${esc(s.id)}">归档</button>`}
        </div>
      </div>`;
  }).join("");

  el.innerHTML = `
    <div class="dialog-backdrop" data-act="mg-close"></div>
    <div class="dialog-card manager-card" role="dialog" aria-modal="true">
      <div class="manager-head">
        <h3>故事管理</h3>
        <button class="icon-btn" data-act="mg-close" aria-label="关闭">×</button>
      </div>
      <div class="manager-create">
        <input id="new-story-title" class="input" placeholder="新故事标题，例如：雨夜便利店">
        <button class="btn primary" data-act="mg-create">创建故事</button>
      </div>
      <div class="manager-list">${rows || '<div class="side-empty">还没有故事</div>'}</div>
      <div class="manager-foot">
        <span class="dim">${esc(shortPath(S.lib && S.lib.library))}</span>
        <span class="dim">归档会移到 stories/_trash/，可手动找回</span>
      </div>
    </div>`;
  el.hidden = false;
  syncLock();
  const r = $("#rename-input");
  if (r) { r.focus(); r.select(); }
}

/* ------------------------------------------------------------------ */
/* copy story with a new style                                         */
/* ------------------------------------------------------------------ */

function openCopyStory(sid) {
  const source = storyById(sid);
  if (!source) return;
  S.copy = { source: sid, sourceTitle: source.title, busy: false };
  renderCopyStory();
}

function closeCopyStory() {
  if (S.copy && S.copy.busy) return;
  S.copy = null;
  renderCopyStory();
}

function renderCopyStory() {
  const el = $("#copy-story");
  if (!el) return;
  if (!S.copy) {
    el.hidden = true;
    el.innerHTML = "";
    syncLock();
    return;
  }
  const c = S.copy;
  el.innerHTML = `
    <div class="dialog-backdrop" data-act="copy-close"></div>
    <div class="dialog-card copy-card" role="dialog" aria-modal="true">
      <div class="manager-head">
        <div>
          <h3>复制故事并换画风</h3>
          <p class="copy-sub">源：${esc(c.sourceTitle)} <code>${esc(c.source)}</code></p>
        </div>
        <button class="icon-btn" data-act="copy-close" aria-label="关闭">×</button>
      </div>
      <div class="copy-form">
        <label class="copy-field">
          <span>新故事标题</span>
          <input id="copy-title" class="input" placeholder="例如：犬夜叉·实验" autocomplete="off">
        </label>
        <label class="copy-field">
          <span>新故事 ID <em>可选，留空自动生成</em></span>
          <input id="copy-id" class="input" placeholder="例如 inuyasha-lab" autocomplete="off">
        </label>
        <label class="copy-field">
          <span>画风中文名</span>
          <input id="copy-style-name" class="input" placeholder="例如：现代日式动画（犬夜叉参考）" autocomplete="off">
        </label>
        <label class="copy-field">
          <span>英文画风提示词 <em>会放在每张图提示词最前面</em></span>
          <input id="copy-style-prompt" class="input"
                 placeholder="Modern Japanese anime illustration style with clean linework, ..." autocomplete="off">
        </label>
        <label class="copy-field">
          <span>中文说明 <em>只写进锚点，不参与生成</em></span>
          <textarea id="copy-style-description" class="copy-desc" rows="3"
                    placeholder="参考《犬夜叉》TV 动画：干净线稿、分层赛璐璐上色、明亮自然色……"></textarea>
        </label>
        <details class="copy-advanced">
          <summary>高级（一般留空，自动生成）</summary>
          <label class="copy-field"><span>镜头画风引用</span>
            <input id="copy-shot-ref" class="input" placeholder="留空 = §N 画风名"></label>
          <label class="copy-field"><span>全局约定行</span>
            <input id="copy-global-row" class="input" placeholder="留空 = | 画风 | §N 画风名：中性 Layout |"></label>
          <label class="copy-field"><span>锚点标题</span>
            <input id="copy-anchor-title" class="input" placeholder="留空 = 画风：画风名"></label>
          <label class="copy-field"><span>锚点编号</span>
            <input id="copy-anchor-num" class="input" type="number" min="1" placeholder="留空自动检测/新建"></label>
          <label class="copy-field"><span>自定义锚点正文</span>
            <textarea id="copy-anchor-body" class="copy-desc" rows="4"
                      placeholder="留空由中文说明 + 英文提示词自动生成"></textarea></label>
        </details>
        <p class="copy-note">会复制 structure.json 和 prompt-anchors.md；新故事从 0 张图开始，不复制旧图、导出和选择记录。旧画风前缀会自动检测。</p>
        <div id="copy-report" class="copy-report" hidden></div>
      </div>
      <div class="dialog-foot">
        <button class="btn ghost" data-act="copy-close">取消</button>
        <button class="btn ghost" data-act="copy-preview">预览替换</button>
        <button class="btn primary" data-act="copy-create">创建副本</button>
      </div>
    </div>`;
  el.hidden = false;
  syncLock();
  const title = $("#copy-title");
  if (title) title.focus();
}

function readCopyForm() {
  const val = (id) => {
    const el = document.getElementById(id);
    return el ? el.value.trim() : "";
  };
  const style = {
    name: val("copy-style-name"),
    prompt: val("copy-style-prompt"),
    description: val("copy-style-description"),
  };
  for (const [id, key] of [
    ["copy-shot-ref", "shot_ref"],
    ["copy-global-row", "global_row"],
    ["copy-anchor-title", "anchor_title"],
    ["copy-anchor-body", "anchor_body"],
  ]) {
    const value = val(id);
    if (value) style[key] = value;
  }
  const num = val("copy-anchor-num");
  if (num) style.anchor_num = Number(num);
  return {
    source: S.copy.source,
    title: val("copy-title"),
    id: val("copy-id") || null,
    style,
  };
}

function copyReportHtml(report) {
  if (!report) return "";
  const r = report;
  const anomalies = [
    ...(r.caption_prompts && r.caption_prompts.anomalies || []),
    ...(r.layout_prompts && r.layout_prompts.anomalies || []),
  ];
  const rows = [
    ["Caption 提示词", r.caption_prompts ? `${r.caption_prompts.replaced}/${r.caption_prompts.total}` : "—"],
    ["Layout 提示词", r.layout_prompts ? `${r.layout_prompts.replaced}/${r.layout_prompts.total}` : "—"],
    ["Layout JSON 合法", r.layout_prompts ? `${r.layout_prompts.json_valid}/${r.layout_prompts.total}` : "—"],
    ["镜头画风字段", r.shot_style_fields
      ? `${(r.shot_style_fields.replaced || 0) + (r.shot_style_fields.inserted || 0)}/${r.shot_style_fields.total}`
      : "—"],
    ["全局约定行", r.global_row && (r.global_row.found || r.global_row.inserted) ? "已更新" : "未找到"],
    ["锚点", r.anchor
      ? `${r.anchor.action === "replace" ? "替换" : "新建"} §${r.anchor.num}`
      : "—"],
    ["旧画风残留", r.leftovers ? `story ${r.leftovers.story} / anchors ${r.leftovers.anchors}` : "—"],
  ];
  const prefix = (r.old_prefixes || [])[0];
  const warnings = r.warnings || [];
  return `
    <div class="copy-report-head">替换预览</div>
    <div class="copy-report-grid">
      ${rows.map(([k, v]) => `<div>${esc(k)}</div><b>${esc(v)}</b>`).join("")}
    </div>
    ${prefix ? `<div class="copy-prefix">旧画风前缀：<code>${esc(prefix.text)}</code>
      <span>（${prefix.matched} 张匹配）</span></div>` : ""}
    ${anomalies.length ? `<div class="copy-warn">未替换镜头：${anomalies.map((a) =>
      `<code>${esc(a.code)}</code> ${esc(a.reason || "")}`).join("；")}</div>` : ""}
    ${warnings.length ? `<ul class="copy-warn">${warnings.map((w) => `<li>${esc(w)}</li>`).join("")}</ul>` : ""}`;
}

async function runCopy(payload, dryRun, el) {
  if (!S.copy || S.copy.busy) return;
  const reportEl = $("#copy-report");
  const buttons = document.querySelectorAll(
    '#copy-story [data-act="copy-preview"], #copy-story [data-act="copy-create"]'
  );
  S.copy.busy = true;
  buttons.forEach((b) => { b.disabled = true; });
  const oldText = el ? el.textContent : "";
  if (el) el.textContent = dryRun ? "预览中…" : "创建中…";
  try {
    const res = await post("/api/stories/copy", { ...payload, dry_run: dryRun });
    if (dryRun) {
      if (reportEl) {
        reportEl.hidden = false;
        reportEl.innerHTML = copyReportHtml(res.report);
      }
      toast("预览完成，检查报告后创建");
    } else {
      S.copy.busy = false;
      closeCopyStory();
      closeManager();
      await refreshLibraryQuiet();
      await switchStory(res.story.id);
      toast(`已创建「${res.story.title}」`);
    }
  } catch (err) {
    toast(err.message || String(err), "err");
    if (reportEl) {
      reportEl.hidden = false;
      reportEl.innerHTML = `<div class="copy-err">${esc(err.message || String(err))}</div>`;
    }
  } finally {
    if (S.copy) S.copy.busy = false;
    buttons.forEach((b) => { b.disabled = false; });
    if (el) el.textContent = oldText;
  }
}

async function handleCopyAct(act) {
  if (!S.copy) return;
  if (act === "copy-close") {
    closeCopyStory();
    return;
  }
  if (S.copy.busy) return;
  const payload = readCopyForm();
  if (act === "copy-preview") {
    await runCopy(payload, true, document.querySelector('[data-act="copy-preview"]'));
    return;
  }
  if (act === "copy-create") {
    if (!payload.title || !payload.style.name || !payload.style.prompt) {
      toast("新标题、画风名、英文画风提示词都要填", "warn");
      return;
    }
    await runCopy(payload, false, document.querySelector('[data-act="copy-create"]'));
  }
}

/* ------------------------------------------------------------------ */
/* edit guards                                                         */
/* ------------------------------------------------------------------ */

async function guardEdit() {
  if (!S.editing) return true;
  const shot = S.state && S.state.shots.find((s) => s.code === S.editing.code);
  const orig = (shot && (shot.raw_prompt || shot.prompt)) || S.editing.orig;
  if (S.editing.text === orig) return true;
  return showDialog({
    title: "放弃未保存的修改？",
    body: `${esc(S.editing.code)} 的提示词已经改动，但还没有写回 <b>structure.json</b>。离开后这些改动会丢失。`,
    okText: "放弃修改",
    cancelText: "继续编辑",
    danger: true,
  });
}

async function leaveEdit() {
  if (!S.editing) return true;
  if (!(await guardEdit())) return false;
  S.editing = null;
  return true;
}

async function leaveAnchorEdit() {
  const e = S.anchorEditing;
  if (!e) return true;
  if (e.title === e.origTitle && e.body === e.origBody) {
    S.anchorEditing = null;
    return true;
  }
  const ok = await showDialog({
    title: "放弃未保存的锚点修改？",
    body: `${e.num == null ? "新锚点" : `锚点 §${e.num}`} 还没有写回 <b>prompt-anchors.md</b>，离开后改动会丢失。`,
    okText: "放弃修改",
    cancelText: "继续编辑",
    danger: true,
  });
  if (ok) S.anchorEditing = null;
  return ok;
}

async function leaveAllEdits() {
  if (!(await leaveEdit())) return false;
  if (!(await leaveAnchorEdit())) return false;
  return true;
}

function startEdit(code) {
  const shot = S.state.shots.find((s) => s.code === code);
  if (!shot) return;
  const raw = shot.raw_prompt || shot.prompt || "";
  S.editing = { code, text: raw, orig: raw };
  S.expanded = false;
  renderView();
  const ta = $(".prompt-input");
  if (ta) {
    ta.focus();
    ta.setSelectionRange(ta.value.length, ta.value.length);
  }
}

function cancelEdit() {
  S.editing = null;
  renderView();
}

function validatePrompt(text) {
  const t = text.replace(/\r\n?/g, "\n");
  if (!t.trim()) return "提示词不能为空";
  const newLayout = t.trimStart().startsWith("{");
  if (newLayout) {
    try {
      JSON.parse(t);
    } catch (err) {
      return `Layout 提示词不是合法 JSON：${err.message}`;
    }
  }
  return null;
}

async function savePrompt(code) {
  const shot = S.state.shots.find((s) => s.code === code);
  if (!shot || !S.editing || S.editing.code !== code || S.saving) return;
  const text = S.editing.text;
  const bad = validatePrompt(text);
  if (bad) { toast(bad, "warn"); return; }
  const orig = shot.raw_prompt || shot.prompt || "";
  if (text.replace(/\s+$/, "") === orig.replace(/\s+$/, "")) {
    S.editing = null;
    renderView();
    toast("提示词没有改动");
    return;
  }
  S.saving = true;
  renderView();
  try {
    const st = await post(`${storyBase()}/prompt`, { code, prompt: text });
    S.state = st;
    S.editing = null;
    render();
    toast(`已写回 structure.json · 备份 ${shortPath(st.backup || "")}`);
  } catch (err) {
    toast(err.message || String(err), "err");
  } finally {
    S.saving = false;
    if (S.editing) renderView();
  }
}

async function askAdd(code) {
  const shot = S.state.shots.find((s) => s.code === code);
  if (!shot) return;
  const ok = await showDialog({
    title: `在 ${shot.label} 后插入镜头？`,
    body: `在「${esc(shot.title)}」之后插入空白镜头。`,
    okText: "插入镜头",
  });
  if (!ok) return;
  try {
    const st = await post(`${storyBase()}/add-shot`, { after: code });
    S.state = st;
    S.selectedCode = st.new_code;
    S.tab = "shots";
    render();
    toast(`已新增 ${st.new_code} · 备份 ${shortPath(st.backup || "")}`);
    startEdit(st.new_code);
  } catch (err) {
    toast(err.message || String(err), "err");
  }
}

async function askDelete(code) {
  const shot = S.state.shots.find((s) => s.code === code);
  if (!shot) return;
  const editingThis = S.editing && S.editing.code === code;
  const hasImages = shot.images.length > 0;
  const ok = await showDialog({
    title: `删除镜头 ${shot.label}？`,
    body: `将删除「${esc(shot.title)}」并清理该镜头的定稿记录。`
      + (hasImages ? `<br>该镜头目前有 ${shot.images.length} 张候选图，删除后这些图会回到「未匹配」。` : "")
      + (editingThis ? "<br>当前未保存的提示词修改会一并丢弃。" : "")
      + "<br>操作前会自动备份 structure.json 到 .state/backups/。",
    okText: "删除镜头",
    danger: true,
  });
  if (!ok) return;
  const idx = S.state.shots.findIndex((s) => s.code === code);
  try {
    S.editing = null;
    const st = await post(`${storyBase()}/delete-shot`, { code });
    S.state = st;
    const shots = S.state.shots;
    S.selectedCode = shots.length ? shots[Math.min(idx, shots.length - 1)].code : null;
    S.tab = "shots";
    render();
    toast(`已从 structure.json 删除 ${code} · 备份 ${shortPath(st.backup || "")}`);
  } catch (err) {
    toast(err.message || String(err), "err");
  }
}

/* ------------------------------------------------------------------ */
/* rendering                                                           */
/* ------------------------------------------------------------------ */

function pickInitialShot() {
  if (!S.state || !S.state.shots.length) return null;
  const first = S.state.shots.find((s) => s.images.length) || S.state.shots[0];
  return first.code;
}

function syncHash() {
  if (!S.storyId) return;
  let h = `#/${enc(S.storyId)}/${S.tab}`;
  if (S.tab === "shots" && S.selectedCode) h += `/${enc(S.selectedCode)}`;
  if (S.tab === "anchors" && S.anchorSel != null) h += `/${S.anchorSel}`;
  if (S.tab === "knowledge" && S.knowFile) h += `/${enc(S.knowFile.path)}`;
  try { history.replaceState(null, "", h); } catch (_) { /* ignore */ }
  captureTabRoute();
  persistTabs();
}

function renderStorySelect() {
  const sel = $("#story-select");
  if (!sel) return;
  const stories = (S.lib && S.lib.stories) || [];
  if (!stories.length) {
    sel.innerHTML = `<option value="">（没有故事）</option>`;
    return;
  }
  sel.innerHTML = stories.map((s) =>
    `<option value="${esc(s.id)}" ${s.id === S.storyId ? "selected" : ""}>${esc(s.title)} · ${s.shots} 镜</option>`
  ).join("");
  sel.value = S.storyId || stories[0].id;
}

function render() {
  if (!S.lib) return;
  renderStoryTabs();
  renderStorySelect();
  renderComfyProfileSelect();
  if (!S.state) {
    $("#view").innerHTML = `<div class="empty big"><div class="empty-title">加载中…</div></div>`;
    return;
  }
  const st = S.state.stats || {};
  const title = (S.state.story && S.state.story.title) || S.storyId;
  document.title = `${title} · 故事工作台`;
  $("#paths").textContent = `${title} · ${shortPath(S.state.paths && S.state.paths.story)}  ·  ${shortPath(S.state.paths && S.state.paths.images)}`;
  $("#stats").innerHTML = `
    <span><b>${st.shots ?? 0}</b> 镜头</span>
    <span class="sep">/</span>
    <span><b>${st.images ?? 0}</b> 图</span>
    <span class="sep">/</span>
    <span class="ok"><b>${st.auto ?? 0}</b> 自动</span>
    <span><b>${st.manual ?? 0}</b> 手动</span>
    <span class="${st.unmatched ? "warn" : "ok"}"><b>${st.unmatched ?? 0}</b> 未匹配</span>
    <span class="picked"><b>${st.picked ?? 0}</b> 定稿</span>
    <span><b>${st.anchors ?? 0}</b> 锚点</span>`;
  $("#tray-count").textContent = st.unmatched ?? 0;
  $("#anchor-count").textContent = st.anchors ?? 0;
  $("#hint").textContent = {
    shots: "点左侧镜头查看候选图；点「设为定稿」锁定一张",
    tray: "严格包含匹配失败的图按组归入镜头",
    anchors: "锚点写回本故事的 prompt-anchors.md",
    export: "把当前定稿复制到本故事的导出目录",
    knowledge: "只读的通用知识，不属于任何故事",
  }[S.tab] || "";
  renderTabs();
  renderSidebar();
  syncSideInputs();
  renderBatchBar();
  renderView();
  syncHash();
  renderSizePicker();
}

function renderTabs() {
  document.querySelectorAll(".tab").forEach((b) => {
    b.classList.toggle("active", b.dataset.tab === S.tab);
  });
}

function syncSideInputs() {
  const search = $("#search");
  if (search && search.value !== S.query) search.value = S.query;
  const only = $("#only-unpicked");
  if (only) only.checked = S.onlyUnpicked;
  const anchorSearch = $("#anchor-search");
  if (anchorSearch && anchorSearch.value !== S.anchorQuery) anchorSearch.value = S.anchorQuery;
}

function renderSidebar() {
  const mode = S.tab === "anchors" ? "anchors" : S.tab === "knowledge" ? "knowledge" : "shots";
  $("#shot-tools").hidden = mode !== "shots";
  $("#anchor-tools").hidden = mode !== "anchors";
  $("#shot-list").hidden = mode !== "shots";
  $("#anchor-list").hidden = mode !== "anchors";
  $("#know-list").hidden = mode !== "knowledge";

  if (mode === "shots") {
    renderShotList();
    $("#side-foot").innerHTML = `
      <p>点左侧镜头查看候选图；点「设为定稿」锁定一张。</p>
      <p>旧版/改写版提示词生成的图在「未匹配」里，按组手动归入。</p>`;
  } else if (mode === "anchors") {
    renderAnchorList();
    $("#side-foot").innerHTML = `
      <p>锚点只在当前故事内生效，写回 <b>prompt-anchors.md</b>。</p>
      <p>数字不自动重排；删除被引用的锚点会提示风险。</p>`;
  } else {
    renderKnowList();
    $("#side-foot").innerHTML = `
      <p>这里只读展示通用知识，不属于任何故事。</p>
      <p>故事专属的角色 / 场景 / 道具请放进当前故事的锚点。</p>`;
  }
}

async function manageStructure(action, el) {
  const body = { act_id: el.dataset.id, code: el.dataset.code };
  const act = S.state.acts.find((item) => item.id === body.act_id);
  const shot = S.state.shots.find((item) => item.code === body.code);
  if (action === "add-act" || action === "update-act") {
    const values = await showDialog({
      title: act ? "重命名幕" : "新增幕",
      form: true,
      body: `<form id="structure-form" class="structure-fields"><label>幕名称<input class="input" name="title" required maxlength="120" value="${esc(act?.title || "")}"></label></form>`,
    });
    if (!values) return;
    body.title = values.title.trim();
    if (!body.title) { toast("请输入幕名称", "warn"); return; }
  } else if (action === "delete-act") {
    if (!await showDialog({ title: "删除空幕？", body: esc(act.title), danger: true })) return;
  } else if (action === "move-act") {
    body.index = Number(el.dataset.index);
  } else if (action === "move-shot" || action === "update-shot") {
    const options = S.state.acts.map((item) =>
      `<option value="${esc(item.id)}" ${item.id === shot.act_id ? "selected" : ""}>第 ${item.position} 幕 · ${esc(item.title)}</option>`
    ).join("");
    const inputs = action === "move-shot"
      ? `<label>目标幕 <select class="select" name="act_id">${options}</select></label>
         <label>目标位置 <input class="input" name="position" type="number" min="1" placeholder="留空移到末尾"></label>`
      : [["title", "标题"], ["size", "尺寸"], ["status", "状态"], ["style", "画风"], ["role", "角色"],
         ["story", "故事内容"], ["notes", "备注"]].map(([key, label]) =>
          `<label>${label}<textarea class="input" name="${key}">${esc(shot[key])}</textarea></label>`).join("");
    const fields = await showDialog({
      title: action === "move-shot" ? "移动镜头" : "编辑镜头资料",
      body: `<form id="structure-form" class="structure-fields">${inputs}</form>`,
      form: true,
    });
    if (!fields) return;
    if (action === "move-shot") {
      body.act_id = fields.act_id;
      if (fields.position !== "") body.index = Number(fields.position) - 1;
    } else {
      body.panel = fields;
    }
  }
  S.state = await post(`${storyBase()}/${action}`, body);
  if (action === "add-shot") S.selectedCode = S.state.new_code;
  S.anchors = null;
  render();
  if (action === "add-shot") startEdit(S.selectedCode);
  toast("已保存");
}

function renderShotList() {
  const el = $("#shot-list");
  if (!S.state) { el.innerHTML = `<div class="side-empty">加载中…</div>`; return; }
  const valid = new Set(S.state.shots.map((s) => s.code));
  S.selectedCodes = new Set([...S.selectedCodes].filter((code) => valid.has(code)));
  const q = S.query.trim().toLowerCase();
  const shots = S.state.shots.filter((s) => {
    if (S.onlyUnpicked && s.picked) return false;
    if (!q) return true;
    return `${s.label} ${s.code} ${s.title} ${s.status}`.toLowerCase().includes(q);
  });
  let html = '<div class="structure-toolbar"><span>故事结构</span><button class="structure-icon" data-act="structure-add-act" title="新增幕" aria-label="新增幕">＋</button></div>';
  for (const act of S.state.acts) {
    const visible = shots.filter((x) => x.act_id === act.id);
    if ((q || S.onlyUnpicked) && !visible.length) continue;
    const id = esc(act.id);
    html += `<section class="act-group" data-act-id="${id}"><div class="act-label" draggable="true" data-drag-act="${id}">
      <input type="checkbox" class="act-check" data-act-id="${id}" data-shot-count="${act.shot_count}"
             ${act.shot_count ? "" : "disabled"} aria-label="选择第 ${act.position} 幕「${esc(act.title)}」的所有镜头"
             title="全选或取消本幕镜头">
      <span class="drag-grip" aria-hidden="true">⠿</span><span class="act-number">第 ${act.position} 幕</span><span class="act-name" data-rename-act="${id}" tabindex="0" title="双击重命名">${esc(act.title)}</span>
      <div class="act-actions">
        <button class="structure-icon" data-act="structure-add-shot" data-id="${id}" title="新增镜头" aria-label="新增镜头">＋</button>
        <button class="structure-icon" data-act="structure-move-act" data-id="${id}" data-index="${act.position - 2}" ${act.position === 1 ? "disabled" : ""} aria-label="上移幕">↑</button>
        <button class="structure-icon" data-act="structure-move-act" data-id="${id}" data-index="${act.position}" ${act.position === S.state.acts.length ? "disabled" : ""} aria-label="下移幕">↓</button>
        ${act.shot_count ? "" : `<button class="structure-icon danger-icon" data-act="structure-delete-act" data-id="${id}" aria-label="删除幕" title="删除幕">×</button>`}
      </div>
    </div>`;
    for (const s of visible) {
      const n = s.images.length;
      const job = activeJob(s.code);
      html += `
        <div class="shot-row" draggable="true" data-drag-shot="${esc(s.code)}" data-parent-act="${id}">
          <input type="checkbox" class="shot-check" data-code="${esc(s.code)}" aria-label="选择 ${esc(s.code)}"
                 title="选择 ${esc(s.code)}">
          <button class="shot-item ${s.code === S.selectedCode ? "active" : ""} ${n ? "" : "noimg"} ${job ? "running" : ""}"
                  data-act="select-shot" data-code="${esc(s.code)}"
                  ${job ? `title="${esc(jobStatusText(job))}"` : ""}>
            <span class="code">${esc(s.label)}</span>
            <span class="title" data-rename-shot="${esc(s.code)}" title="双击重命名">${esc(s.title)}</span>
            <span class="count">${n || "—"}</span>
            <span class="dot ${s.picked ? "on" : ""}">${s.picked ? "✓" : ""}</span>
          </button>
          <button class="structure-icon shot-delete danger-icon" data-act="ask-delete" data-code="${esc(s.code)}" title="删除镜头" aria-label="删除镜头">×</button>
        </div>`;
    }
    html += `<div class="act-drop" data-drop-act="${id}"></div></section>`;
  }
  el.innerHTML = html || `<div class="side-empty">没有匹配的镜头</div>`;
  renderShotSelection();
  renderShotJobDots();
}

function renderShotSelection() {
  const selectedByAct = new Map();
  for (const shot of S.state.shots) {
    if (!S.selectedCodes.has(shot.code)) continue;
    selectedByAct.set(shot.act_id, (selectedByAct.get(shot.act_id) || 0) + 1);
  }
  const list = $("#shot-list");
  for (const input of list.querySelectorAll(".shot-check")) {
    input.checked = S.selectedCodes.has(input.dataset.code);
  }
  for (const input of list.querySelectorAll(".act-check")) {
    const selected = selectedByAct.get(input.dataset.actId) || 0;
    const total = Number(input.dataset.shotCount);
    input.checked = total > 0 && selected === total;
    input.indeterminate = selected > 0 && selected < total;
  }
}

function renderShotJobDots() {
  document.querySelectorAll("#shot-list .shot-item[data-code]").forEach((btn) => {
    const job = activeJob(btn.dataset.code);
    btn.classList.toggle("running", !!job);
    if (job) btn.title = activeJobsText(btn.dataset.code);
    else btn.removeAttribute("title");
  });
}

let structureDrag = null;
document.addEventListener("dblclick", async (event) => {
  const target = event.target.closest("[data-rename-act], [data-rename-shot]");
  if (!target || target.querySelector("input")) return;
  event.preventDefault();
  event.stopPropagation();
  if (!(await leaveEdit())) return;
  const original = target.textContent;
  const input = document.createElement("input");
  input.className = "structure-rename";
  input.value = original;
  target.replaceChildren(input);
  input.focus();
  input.select();
  let done = false;
  const finish = async (save) => {
    if (done) return;
    done = true;
    const title = input.value.trim();
    if (!save || !title || title === original) { target.textContent = original; return; }
    try {
      const isAct = !!target.dataset.renameAct;
      S.state = await post(`${storyBase()}/${isAct ? "update-act" : "update-shot"}`, isAct
        ? { act_id: target.dataset.renameAct, title }
        : { code: target.dataset.renameShot, panel: { title } });
      render();
    } catch (err) {
      target.textContent = original;
      toast(err.message || String(err), "err");
    }
  };
  input.addEventListener("click", (e) => e.stopPropagation());
  input.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Enter") { e.preventDefault(); finish(true); }
    if (e.key === "Escape") { e.preventDefault(); finish(false); }
  });
  input.addEventListener("blur", () => finish(true));
});

document.addEventListener("dragstart", (event) => {
  const shot = event.target.closest("[data-drag-shot]");
  const act = event.target.closest("[data-drag-act]");
  if (!shot && !act) return;
  if (S.query.trim() || S.onlyUnpicked || S.editing) {
    event.preventDefault();
    toast("请先退出筛选和编辑，再拖动排序", "warn");
    return;
  }
  structureDrag = shot ? { kind: "shot", id: shot.dataset.dragShot } : { kind: "act", id: act.dataset.dragAct };
  event.dataTransfer.effectAllowed = "move";
  event.dataTransfer.setData("text/plain", structureDrag.id);
  requestAnimationFrame(() => event.target.classList.add("dragging"));
});
document.addEventListener("dragover", (event) => {
  if (!structureDrag) return;
  const target = structureDrag.kind === "shot"
    ? event.target.closest("[data-drag-shot], [data-drop-act], [data-drag-act]")
    : event.target.closest("[data-drag-act]");
  if (!target) return;
  event.preventDefault();
  document.querySelectorAll(".drop-before, .drop-after, .drop-inside").forEach((el) => el.classList.remove("drop-before", "drop-after", "drop-inside"));
  const inside = structureDrag.kind === "shot" && !target.dataset.dragShot;
  const after = event.clientY > target.getBoundingClientRect().top + target.getBoundingClientRect().height / 2;
  target.classList.add(inside ? "drop-inside" : after ? "drop-after" : "drop-before");
});
document.addEventListener("drop", async (event) => {
  if (!structureDrag) return;
  const target = structureDrag.kind === "shot"
    ? event.target.closest("[data-drag-shot], [data-drop-act], [data-drag-act]")
    : event.target.closest("[data-drag-act]");
  if (!target) return;
  event.preventDefault();
  const drag = structureDrag;
  structureDrag = null;
  const after = target.classList.contains("drop-after");
  try {
    let body;
    if (drag.kind === "act") {
      const acts = S.state.acts.map((a) => a.id);
      if (target.dataset.dragAct === drag.id) return;
      acts.splice(acts.indexOf(drag.id), 1);
      body = { act_id: drag.id, index: acts.indexOf(target.dataset.dragAct) + (after ? 1 : 0) };
    } else {
      const actId = target.dataset.parentAct || target.dataset.dropAct || target.dataset.dragAct;
      const shots = S.state.shots.filter((s) => s.act_id === actId && s.code !== drag.id);
      if (target.dataset.dragShot === drag.id) return;
      const index = target.dataset.dragShot ? shots.findIndex((s) => s.code === target.dataset.dragShot) + (after ? 1 : 0) : shots.length;
      body = { code: drag.id, act_id: actId, index };
    }
    S.state = await post(`${storyBase()}/move-${drag.kind}`, body);
    S.anchors = null;
    render();
    toast("顺序已更新");
  } catch (err) { toast(err.message || String(err), "err"); }
  finally { document.querySelectorAll(".dragging, .drop-before, .drop-after, .drop-inside").forEach((el) => el.classList.remove("dragging", "drop-before", "drop-after", "drop-inside")); }
});
document.addEventListener("dragend", () => {
  structureDrag = null;
  document.querySelectorAll(".dragging, .drop-before, .drop-after, .drop-inside").forEach((el) => el.classList.remove("dragging", "drop-before", "drop-after", "drop-inside"));
});

function renderBatchBar() {
  const bar = $("#batch-bar");
  if (!bar) return;
  const count = (S.selectedCodes && S.selectedCodes.size) || 0;
  bar.hidden = S.tab !== "shots" || count === 0;
  const counter = $("#batch-count");
  if (counter) counter.textContent = count ? `已选 ${count} 个` : "";
  const all = !!(S.state && S.state.shots.length && count === S.state.shots.length);
  const selAll = $('[data-act="select-all-shots"]');
  if (selAll) selAll.textContent = all ? "取消全选" : "全选";
  const gen = $('[data-act="batch-generate"]');
  if (gen) gen.disabled = !count || !!(S.comfy && !S.comfy.configured);
}

async function doBatchGenerate() {
  if (!S.state) return;
  const valid = new Set(S.state.shots.map((s) => s.code));
  const codes = [...S.selectedCodes].filter((code) => valid.has(code));
  if (!codes.length) {
    toast("先勾选镜头", "warn");
    return;
  }
  const profile = currentComfyProfile();
  const body = { codes, count: 1 };
  if (profile) body.profile = profile.id;
  const btn = document.querySelector('[data-act="batch-generate"]');
  if (btn) {
    btn.disabled = true;
    btn.textContent = "提交中…";
  }
  try {
    const res = await post(`${storyBase()}/generate-batch`, body);
    const jobs = res.jobs || [];
    for (const job of jobs) {
      S.jobs = [job, ...(S.jobs || []).filter((j) => j.id !== job.id)];
    }
    if (jobs.length) {
      toast(`已提交 ${jobs.length} 个镜头${profile ? ` · ${profile.label}` : ""}`);
      startJobPolling();
      renderShotJobDots();
    }
    if (res.errors && res.errors.length) {
      const detail = res.errors.slice(0, 3)
        .map((e) => `${e.code}: ${e.error}`).join("；");
      toast(`跳过 ${res.errors.length} 个${detail ? `：${detail}` : ""}`, "warn");
    }
  } catch (err) {
    toast(err.message || String(err), "err");
    refreshComfy().then(renderJobStatusOnly);
  } finally {
    if (btn) btn.textContent = "生成所选";
    renderBatchBar();
  }
}

function renderAnchorList() {
  const el = $("#anchor-list");
  if (!S.anchors) { el.innerHTML = `<div class="side-empty">加载中…</div>`; return; }
  const q = S.anchorQuery.trim().toLowerCase();
  const secs = S.anchors.sections.filter((a) =>
    !q || `${a.num} ${a.title} ${a.body}`.toLowerCase().includes(q));
  el.innerHTML = secs.map((a) => `
    <button class="anchor-item ${a.num === S.anchorSel ? "active" : ""}"
            data-act="anchor-select" data-num="${a.num}">
      <span class="num">§${a.num}</span>
      <span class="title">${esc(a.title)}</span>
      ${a.ref_count ? `<span class="ref" title="被 ${a.ref_count} 个镜头引用">${a.ref_count}</span>` : ""}
    </button>`).join("") || `<div class="side-empty">${q ? "没有匹配的锚点" : "还没有锚点"}</div>`;
}

function renderKnowList() {
  const el = $("#know-list");
  if (!S.knowledge) { el.innerHTML = `<div class="side-empty">加载中…</div>`; return; }
  const files = S.knowledge.files || [];
  el.innerHTML = files.map((f) => {
    const parts = f.path.split("/");
    const dir = parts.slice(0, -1).join("/");
    return `
      <button class="know-item ${S.knowFile && S.knowFile.path === f.path ? "active" : ""}"
              data-act="know-open" data-path="${esc(f.path)}">
        <span class="know-name">${esc(f.name)}</span>
        ${dir ? `<span class="know-dir">${esc(dir)}</span>` : ""}
      </button>`;
  }).join("") || `<div class="side-empty">knowledge/ 里还没有文件</div>`;
}

function layoutSummary(prompt) {
  try {
    const j = JSON.parse(prompt);
    const cap = (j.summary && j.summary.caption) || "";
    const items = Array.isArray(j.items) ? j.items : [];
    const labels = [...new Set(items.map((i) => i.label).filter(Boolean))];
    return { cap, count: items.length, labels, canvas: (j.summary && j.summary.canvas) || "" };
  } catch (_) {
    return null;
  }
}

function prettyPrompt(prompt) {
  if (!prompt || !prompt.trimStart().startsWith("{")) return prompt || "";
  const s = layoutSummary(prompt);
  if (!s || !s.cap) return prompt;
  return s.cap + (s.count ? `（Layout · ${s.count} 个元素）` : "");
}

function renderView() {
  if (!S.state) return;
  if (S.tab === "tray") renderTray();
  else if (S.tab === "anchors") renderAnchorsView();
  else if (S.tab === "export") renderExportView();
  else if (S.tab === "knowledge") renderKnowledgeView();
  else renderShot();
}

/* ------------------------------------------------------------------ */
/* shot view                                                           */
/* ------------------------------------------------------------------ */

function renderShot() {
  let shot = S.state.shots.find((s) => s.code === S.selectedCode);
  if (!shot) {
    shot = S.state.shots.find((s) => s.images.length) || S.state.shots[0];
    if (!shot) {
      $("#view").innerHTML = `<div class="empty big">台账里没有镜头</div>`;
      return;
    }
    S.selectedCode = shot.code;
  }

  if (S.editing && S.editing.code !== shot.code) S.editing = null;
  const editing = S.editing && S.editing.code === shot.code;
  const job = activeJob(shot.code);

  const mode = S.promptMode[shot.code] || (shot.is_layout ? "summary" : "raw");
  const summary = shot.is_layout ? layoutSummary(shot.prompt) : null;
  let text = shot.prompt;
  let summaryNote = "";
  if (mode === "summary" && summary) {
    text = summary.cap || shot.prompt;
    if (summary.count) {
      summaryNote = `Layout · ${summary.count} 个元素${summary.labels.length ? "：" + summary.labels.join("、") : ""}`;
    }
  }
  const words = shot.prompt.split(/\s+/).filter(Boolean).length;

  const cards = shot.images.map((img) => {
    const picked = shot.picked === img.file;
    return `
      <article class="card ${picked ? "picked" : ""}">
        <div class="thumb-wrap" data-act="zoom" data-scope="shot" data-id="${esc(shot.code)}" data-file="${esc(img.file)}">
          <img loading="lazy" src="${storyBase()}/thumb/${enc(img.file)}" alt="${esc(img.file)}">
          ${picked ? `<span class="badge ok">定稿</span>` : ""}
          ${img.attached === "manual" ? `<span class="badge manual">手动</span>` : ""}
        </div>
        <div class="card-body">
          <div class="file" title="${esc(img.file)}">${esc(img.file)}</div>
          <div class="meta">${img.w}×${img.h}${img.seed != null ? ` · seed ${img.seed}` : ""} · ${esc(img.source || "未知")} · ${fmtDate(img.mtime)}</div>
          <div class="card-actions">
            <button class="btn tiny ${picked ? "ok" : ""}" data-act="pick"
                    data-code="${esc(shot.code)}" data-file="${esc(img.file)}" ${picked ? "disabled" : ""}>
              ${picked ? "已定稿" : "设为定稿"}
            </button>
            <button class="btn tiny ghost" data-act="detach" data-file="${esc(img.file)}">移出</button>
          </div>
        </div>
      </article>`;
  }).join("");

  const empty = `
    <div class="empty big">
      <div class="empty-title">这个镜头还没有候选图</div>
      <p>如果图已经生成，去「未匹配」里手动归入；也请确认这张图是用当前台账提示词生成的。</p>
      <button class="btn" data-act="goto-tray">去未匹配 →</button>
    </div>`;

  $("#view").innerHTML = `
    <div class="shot-head">
      <div class="shot-title">
        <span class="code-big" title="${esc(shot.code)}">${esc(shot.label)}</span>
        <h2>${esc(shot.title)}</h2>
      </div>
      <div class="chips">
        <span class="chip">${esc(shot.form)}</span>
        ${shot.size ? (shot.is_layout
          ? `<span class="chip" title="Layout 尺寸由 JSON 决定">${esc(shot.size)}</span>`
          : `<button class="chip chip-btn" data-act="gen-size-open" data-code="${esc(shot.code)}"
                     title="选择本次生图尺寸（不改变台账）" ${editing ? "disabled" : ""}>${esc(shot.size)} ▾</button>`) : ""}
        <span class="chip ${statusClass(shot.status)}">${esc(shot.status)}</span>
        <span class="chip ${shot.images.length ? "" : "warn"}">${shot.images.length} 张候选</span>
        <span class="chip ${shot.picked ? "ok" : ""}">${shot.picked ? "已定稿" : "未定稿"}</span>
        <span class="gen-split">
          <button class="btn tiny primary gen-btn" data-act="generate" data-code="${esc(shot.code)}"
                  ${editing ? "disabled" : ""}
                  title="${editing ? "先保存提示词" : "用台账尺寸把当前提示词提交给 ComfyUI"}">
            ${editing ? "先保存提示词" : "开始生图"}
          </button>
          ${shot.is_layout ? "" : `
            <button class="btn tiny primary gen-caret" data-act="gen-size-open" data-code="${esc(shot.code)}"
                    ${editing ? "disabled" : ""} title="选择本次生图尺寸">▾</button>`}
        </span>
        <span class="gen-state${job ? " run" : ""}" data-gen-state="${esc(shot.code)}">${esc(activeJobsText(shot.code))}</span>
      </div>
    </div>

    <section class="prompt-panel ${editing ? "editing" : ""}">
      <div class="panel-head">
        <div class="panel-tabs">
          ${shot.is_layout && !editing ? `
            <button class="mini ${mode === "summary" ? "on" : ""}" data-act="prompt-mode" data-mode="summary" data-code="${esc(shot.code)}">画面摘要</button>
            <button class="mini ${mode === "raw" ? "on" : ""}" data-act="prompt-mode" data-mode="raw" data-code="${esc(shot.code)}">原始 JSON</button>`
          : `<span class="panel-label">台账提示词${editing ? " · 编辑中" : ""}</span>`}
        </div>
        <div class="panel-actions">
          ${summaryNote && !editing ? `<span class="dim">${esc(summaryNote)}</span>` : ""}
          ${editing ? "" : `
            <span class="dim">${words} 词</span>
            <button class="btn tiny ghost" data-act="copy-prompt" data-code="${esc(shot.code)}">复制</button>
            <button class="btn tiny ghost" data-act="toggle-expand">${S.expanded ? "收起" : "展开"}</button>
            <button class="btn tiny ghost" data-act="edit-prompt" data-code="${esc(shot.code)}">编辑</button>
            <button class="btn tiny ghost" data-act="structure-update-shot" data-code="${esc(shot.code)}">编辑资料</button>
            <button class="btn tiny ghost" data-act="structure-move-shot" data-code="${esc(shot.code)}">移动镜头</button>
            <button class="btn tiny ghost" data-act="add-p" data-code="${esc(shot.code)}">＋ 插入镜头</button>
            <button class="btn tiny danger ghost" data-act="ask-delete" data-code="${esc(shot.code)}">删除镜头</button>`}
        </div>
      </div>
      ${editing ? `
        <textarea class="prompt-input" data-code="${esc(shot.code)}" spellcheck="false"
                  aria-label="编辑台账提示词">${esc(S.editing.text)}</textarea>
        <div class="editor-foot">
          <span class="editor-note">保存会直接写回 <b>structure.json</b>，并自动备份到 .state/backups/。Ctrl+Enter 保存，Esc 取消。</span>
          <button class="btn tiny ghost" data-act="cancel-edit" ${S.saving ? "disabled" : ""}>取消</button>
          <button class="btn tiny primary" data-act="save-prompt" data-code="${esc(shot.code)}" ${S.saving ? "disabled" : ""}>
            ${S.saving ? "保存中…" : "保存"}
          </button>
        </div>`
      : `<div class="prompt-text ${S.expanded ? "expanded" : ""}">${esc(text)}</div>`}
      ${shot.story ? `<div class="story-line"><span>故事</span>${esc(shot.story)}</div>` : ""}
    </section>

    ${shot.images.length ? `<div class="grid">${cards}</div>` : empty}
  `;
}

function shotOptions(selected) {
  let out = `<option value="">选择镜头…</option>`;
  let last = null;
  for (const s of S.state.shots) {
    if (s.act_id !== last) {
      if (last) out += `</optgroup>`;
      out += `<optgroup label="${esc(s.act)}">`;
      last = s.act_id;
    }
    out += `<option value="${esc(s.code)}" ${s.code === selected ? "selected" : ""}>${esc(s.label)} · ${esc(s.title)}</option>`;
  }
  if (last) out += `</optgroup>`;
  return out;
}

function renderTray() {
  const st = S.state.stats;
  const q = S.trayQuery.trim().toLowerCase();
  const groups = S.state.groups.filter((g) => !q || (g.prompt || "").toLowerCase().includes(q));

  let html = `
    <div class="tray-head">
      <div class="tray-copy">
        <h2>未匹配图片 <span class="pill">${st.unmatched}</span></h2>
        <p>严格按包含关系匹配：图内提示词必须完整包含当前台账提示词。匹配不上就留在这里，不做相似度兜底。<br>
           按内嵌提示词分组，一次把一整组手动归入某个镜头。</p>
      </div>
      <input id="tray-search" class="input" value="${esc(S.trayQuery)}" placeholder="搜索未匹配提示词…" autocomplete="off">
    </div>`;

  if (!groups.length) {
    html += `<div class="empty big">
      <div class="empty-title">${q ? "没有符合搜索的未匹配图片" : "所有图片都已归位"}</div>
      <p>${q ? "换个关键词试试。" : "剩下只需要在「按镜头」里选定稿。"}</p>
    </div>`;
    $("#view").innerHTML = html;
    return;
  }

  html += `<div class="groups">${groups.map((g) => {
    const n = g.files.length;
    const excerpt = prettyPrompt(g.prompt) || "（没有读取到内嵌提示词）";
    const thumbs = g.files.slice(0, 6).map((f) => `
      <button class="mini-thumb" data-act="zoom" data-scope="group" data-id="${g.id}" data-file="${esc(f.file)}">
        <img loading="lazy" src="${storyBase()}/thumb/${enc(f.file)}" alt="${esc(f.file)}">
      </button>`).join("");
    return `
      <article class="group">
        <div class="group-thumbs">
          ${thumbs}
          ${n > 6 ? `<span class="more">+${n - 6}</span>` : ""}
        </div>
        <div class="group-main">
          <div class="group-top">
            <span class="count-badge">${n} 张</span>
            <span class="dim">同一段图内提示词</span>
          </div>
          <div class="group-prompt" title="${esc(excerpt)}">${esc(excerpt)}</div>
          <div class="group-actions">
            <select class="select" data-group="${g.id}">${shotOptions("")}</select>
            <button class="btn tiny" data-act="assign-group" data-group="${g.id}">归入此镜头</button>
            <button class="btn tiny ghost" data-act="copy-group" data-group="${g.id}">复制提示词</button>
            <button class="btn tiny ghost" data-act="zoom" data-scope="group" data-id="${g.id}" data-file="${esc(g.files[0].file)}">查看大图</button>
          </div>
        </div>
      </article>`;
  }).join("")}</div>`;

  $("#view").innerHTML = html;
}

/* ------------------------------------------------------------------ */
/* anchors view                                                        */
/* ------------------------------------------------------------------ */

function anchorSection(num) {
  if (!S.anchors) return null;
  return S.anchors.sections.find((a) => a.num === Number(num)) || null;
}

async function ensureAnchors() {
  S.anchors = await api(`${storyBase()}/anchors`);
  if (S.anchorSel != null && !anchorSection(S.anchorSel)) S.anchorSel = null;
  if (S.anchorSel == null && !S.anchorEditing && S.anchors.sections.length) {
    S.anchorSel = S.anchors.sections[0].num;
  }
}

function setAnchorSelection(num) {
  S.anchorSel = num;
  render();
}

function startAnchorEdit(num) {
  const sec = anchorSection(num);
  if (!sec) return;
  S.anchorEditing = {
    num: sec.num,
    title: sec.title,
    body: sec.body,
    origTitle: sec.title,
    origBody: sec.body,
  };
  render();
  const t = $("#anchor-title");
  if (t) { t.focus(); t.setSelectionRange(t.value.length, t.value.length); }
}

function startAnchorAdd() {
  S.anchorEditing = {
    num: null,
    title: "",
    body: "",
    origTitle: "",
    origBody: "",
    after: S.anchorSel,
  };
  render();
  const t = $("#anchor-title");
  if (t) t.focus();
}

async function saveAnchor() {
  const e = S.anchorEditing;
  if (!e || S.anchorSaving) return;
  if (!e.title.trim()) { toast("锚点标题不能为空", "warn"); return; }
  S.anchorSaving = true;
  render();
  try {
    let res;
    if (e.num == null) {
      res = await post(`${storyBase()}/anchors`, {
        title: e.title,
        body: e.body,
        after: e.after == null ? null : e.after,
      });
      S.anchorSel = res.num;
    } else {
      res = await patch(`${storyBase()}/anchors/${e.num}`, { title: e.title, body: e.body });
      S.anchorSel = e.num;
    }
    S.anchors = res;
    S.anchorEditing = null;
    render();
    toast(`已写回 prompt-anchors.md${res.backup ? ` · 备份 ${shortPath(res.backup)}` : ""}`);
  } catch (err) {
    toast(err.message || String(err), "err");
  } finally {
    S.anchorSaving = false;
    if (S.anchorEditing) render();
  }
}

async function askDeleteAnchor(num) {
  const sec = anchorSection(num);
  if (!sec) return;
  const refs = sec.ref_codes || [];
  const ok = await showDialog({
    title: `删除锚点 §${num}？`,
    body: `将从 <b>prompt-anchors.md</b> 删除「${esc(sec.title)}」。`
      + (refs.length
        ? `<br><b>它仍被 ${refs.length} 个镜头引用：</b>${esc(refs.join("、"))}。<br>删除后这些镜头会留下悬空引用，请先更新 structure.json。`
        : "<br>当前没有镜头引用它。"),
    okText: refs.length ? "仍然删除" : "删除锚点",
    danger: true,
  });
  if (!ok) return;
  try {
    const res = await del(`${storyBase()}/anchors/${num}${refs.length ? "?force=1" : ""}`);
    const old = S.anchors.sections;
    const idx = old.findIndex((a) => a.num === num);
    S.anchors = res;
    S.anchorEditing = null;
    S.anchorSel = res.sections.length ? res.sections[Math.min(idx, res.sections.length - 1)].num : null;
    render();
    toast(`已删除锚点 §${num}`);
  } catch (err) {
    toast(err.message || String(err), "err");
  }
}

function renderAnchorsView() {
  if (!S.anchors) {
    $("#view").innerHTML = `<div class="empty big"><div class="empty-title">加载锚点…</div></div>`;
    return;
  }
  if (S.anchorEditing) {
    const e = S.anchorEditing;
    const isNew = e.num == null;
    $("#view").innerHTML = `
      <div class="shot-head">
        <div class="shot-title">
          <span class="code-big">${isNew ? "新增" : `§${e.num}`}</span>
          <h2>${isNew ? "新锚点" : esc(e.title || "编辑锚点")}</h2>
        </div>
        <div class="chips"><span class="chip">写回 prompt-anchors.md</span></div>
      </div>
      <section class="prompt-panel editing">
        <div class="panel-head">
          <div class="panel-tabs"><span class="panel-label">锚点编辑</span></div>
          <div class="panel-actions"><span id="anchor-char" class="dim">${e.body.length} 字符</span></div>
        </div>
        <div class="anchor-form">
          <label class="form-row">
            <span>标题</span>
            <input id="anchor-title" class="input" value="${esc(e.title)}" placeholder="例如：雨夜街道（已验收）">
          </label>
          <label class="form-row">
            <span>正文</span>
            <textarea id="anchor-body" class="prompt-input anchor-input" spellcheck="false"
                      placeholder="可直接拼进提示词的英文正文；支持 Markdown 代码块。">${esc(e.body)}</textarea>
          </label>
        </div>
        <div class="editor-foot">
          <span class="editor-note">保存会直接写回 <b>prompt-anchors.md</b>，并自动备份到 .state/backups/。Ctrl+Enter 保存，Esc 取消。</span>
          <button class="btn tiny ghost" data-act="anchor-cancel" ${S.anchorSaving ? "disabled" : ""}>取消</button>
          <button class="btn tiny primary" data-act="anchor-save" ${S.anchorSaving ? "disabled" : ""}>
            ${S.anchorSaving ? "保存中…" : "保存"}
          </button>
        </div>
      </section>`;
    return;
  }

  const sec = anchorSection(S.anchorSel);
  const preamble = `
    <details class="preamble" ${sec ? "" : "open"}>
      <summary>拼接顺序 / 总说明</summary>
      <div class="anchor-body">${mdToHtml(S.anchors.preamble || "（没有总说明）")}</div>
    </details>`;

  if (!sec) {
    $("#view").innerHTML = `
      ${preamble}
      <div class="empty big">
        <div class="empty-title">还没有锚点</div>
        <p>把角色、衣装、场景、道具、画风等可复用片段沉淀成编号锚点，structure.json 里只用 §N 引用。</p>
        <button class="btn primary" data-act="anchor-add">＋ 新增第一个锚点</button>
      </div>`;
    return;
  }

  const refs = sec.ref_codes || [];
  const refHtml = refs.length
    ? `<div class="anchor-refs"><span>被引用</span>${refs.map((c) =>
        `<button class="ref-chip" data-act="goto-shot" data-code="${esc(c)}">${esc(c)}</button>`).join("")}</div>`
    : `<div class="anchor-refs"><span>引用</span><span class="dim">当前 structure.json 没有镜头引用 §${sec.num}</span></div>`;

  $("#view").innerHTML = `
    <div class="shot-head">
      <div class="shot-title">
        <span class="code-big">§${sec.num}</span>
        <h2>${esc(sec.title)}</h2>
      </div>
      <div class="chips">
        <span class="chip ${refs.length ? "ok" : ""}">${refs.length} 个镜头引用</span>
        <span class="chip">${sec.body.length} 字符</span>
      </div>
    </div>

    <div class="anchor-actions">
      <button class="btn tiny ghost" data-act="anchor-edit" data-num="${sec.num}">编辑</button>
      <button class="btn tiny ghost" data-act="anchor-copy" data-num="${sec.num}">复制正文</button>
      <button class="btn tiny ghost" data-act="anchor-reload">重新读取</button>
      <button class="btn tiny danger ghost" data-act="anchor-delete" data-num="${sec.num}">删除锚点</button>
    </div>

    ${refHtml}
    <article class="anchor-body">${mdToHtml(sec.body)}</article>
    ${preamble}`;
}

/* ------------------------------------------------------------------ */
/* export view                                                         */
/* ------------------------------------------------------------------ */

async function ensureExport() {
  S.exportInfo = await api(`${storyBase()}/export`);
}

async function doExport() {
  const r = await post(`${storyBase()}/export`, {});
  toast(`已导出 ${r.count} 张到 ${r.dir}`);
  S.exportInfo = null;
  if (S.tab === "export") {
    try { await ensureExport(); } catch (_) { /* ignore */ }
    render();
  }
  refreshLibraryQuiet();
}

function exportItems() {
  return (S.exportInfo && S.exportInfo.manifest) || [];
}

function findExport(file) {
  return exportItems().find((m) => m.file === file) || null;
}

function renderExportView() {
  if (!S.exportInfo) {
    $("#view").innerHTML = `<div class="empty big"><div class="empty-title">读取导出目录…</div></div>`;
    return;
  }
  const items = exportItems();
  const head = `
    <div class="tray-head">
      <div class="tray-copy">
        <h2>定稿导出 <span class="pill">${items.length}</span></h2>
        <p>把当前定稿复制到本故事的 <code>exports/final/</code>，同时生成 <code>manifest.json</code> 与 <code>选图清单.md</code>。<br>
           ${esc(S.exportInfo.dir)}</p>
      </div>
      <div class="export-actions">
        <button class="btn ghost" data-act="export-reveal">打开导出目录</button>
        <button class="btn primary" data-act="export">重新导出</button>
      </div>
    </div>`;

  if (!items.length) {
    $("#view").innerHTML = head + `
      <div class="empty big">
        <div class="empty-title">还没有导出内容</div>
        <p>先在「按镜头」里给镜头设定稿，再点「重新导出」。</p>
      </div>`;
    return;
  }

  const cards = items.map((m, idx) => `
    <article class="card">
      <div class="thumb-wrap" data-act="zoom-export" data-index="${idx}" data-file="${esc(m.file)}">
        <img loading="lazy" src="${storyBase()}/image/${enc(m.file)}" alt="${esc(m.file)}">
        <span class="badge ok">定稿</span>
      </div>
      <div class="card-body">
        <div class="file"><span class="code-inline">${esc(m.label)}</span> ${esc(m.title)}</div>
        <div class="meta">${esc(m.file)}${m.seed ? ` · seed ${m.seed}` : ""}</div>
        <div class="card-actions">
          <button class="btn tiny ghost" data-act="goto-shot" data-code="${esc(m.code)}">定位镜头</button>
          <button class="btn tiny ghost" data-act="copy-export" data-file="${esc(m.file)}">复制提示词</button>
        </div>
      </div>
    </article>`).join("");

  $("#view").innerHTML = head + `<div class="grid">${cards}</div>`;
}

/* ------------------------------------------------------------------ */
/* knowledge view                                                      */
/* ------------------------------------------------------------------ */

async function ensureKnowledge() {
  S.knowledge = await api("/api/knowledge");
}

async function loadKnowFile(rel) {
  S.knowFile = await api(`/api/knowledge/file?path=${enc(rel)}`);
}

function renderKnowledgeView() {
  if (!S.knowledge) {
    $("#view").innerHTML = `<div class="empty big"><div class="empty-title">读取知识库…</div></div>`;
    return;
  }
  if (!S.knowFile) {
    $("#view").innerHTML = `
      <div class="tray-head">
        <div class="tray-copy">
          <h2>通用知识库 <span class="pill">${(S.knowledge.files || []).length}</span></h2>
          <p>这里是给任何 AI 模型、任何故事复用的只读知识，不属于当前故事。<br>
             ${esc(S.knowledge.dir)}</p>
        </div>
        <div class="export-actions">
          <button class="btn ghost" data-act="know-refresh">刷新列表</button>
          <button class="btn ghost" data-act="know-reveal">打开目录</button>
        </div>
      </div>
      <div class="empty big">
        <div class="empty-title">从左侧选择一个文件</div>
        <p>提示词模板、skill 说明等通用资料都在这里。</p>
      </div>`;
    return;
  }

  const f = S.knowFile;
  const isMd = /\.(md|markdown)$/i.test(f.path);
  const body = isMd
    ? mdToHtml(f.content)
    : `<pre class="md-code">${esc(f.content)}</pre>`;

  $("#view").innerHTML = `
    <div class="tray-head">
      <div class="tray-copy">
        <h2>${esc(f.path.split("/").pop())}</h2>
        <p><code>${esc(f.path)}</code> · ${(f.size / 1024).toFixed(1)} KB · 只读</p>
      </div>
      <div class="export-actions">
        <button class="btn tiny ghost" data-act="know-copy">复制全文</button>
        <button class="btn tiny ghost" data-act="know-refresh">刷新列表</button>
        <button class="btn tiny ghost" data-act="know-reveal">打开目录</button>
      </div>
    </div>
    <article class="anchor-body know-body">${body}</article>`;
}

/* ------------------------------------------------------------------ */
/* lightbox                                                            */
/* ------------------------------------------------------------------ */

function isPicked(code, file) {
  const shot = S.state.shots.find((s) => s.code === code);
  return !!shot && shot.picked === file;
}

function openLightbox(items, index, code, exportMode = false) {
  if (!items || !items.length) return;
  S.lb = {
    items,
    index: Math.max(0, Math.min(index, items.length - 1)),
    code: code || null,
    exportMode,
  };
  $("#lightbox").hidden = false;
  renderLightbox();
  syncLock();
}

function closeLightbox() {
  S.lb = null;
  $("#lightbox").hidden = true;
  syncLock();
}

function lbNav(delta) {
  if (!S.lb) return;
  const next = S.lb.index + delta;
  if (next < 0 || next >= S.lb.items.length) return;
  S.lb.index = next;
  renderLightbox();
}

function renderLightbox() {
  const lb = S.lb;
  if (!lb) return;
  const item = lb.items[lb.index];
  const code = lb.code;
  const status = lb.exportMode
    ? "定稿导出"
    : item.attached === "manual" ? "手动归入" : item.attached === "auto" ? "自动匹配" : "未匹配";
  const picked = !lb.exportMode && code ? isPicked(code, item.file) : false;

  $("#lightbox").innerHTML = `
    <div class="lb-backdrop" data-act="lb-close"></div>
    <div class="lb-stage">
      <button class="lb-nav prev" data-act="lb-prev" ${lb.index === 0 ? "disabled" : ""}>‹</button>
      <img src="${storyBase()}/image/${enc(item.file)}" alt="${esc(item.file)}">
      <button class="lb-nav next" data-act="lb-next" ${lb.index === lb.items.length - 1 ? "disabled" : ""}>›</button>
      <button class="lb-close" data-act="lb-close">×</button>
    </div>
    <aside class="lb-side">
      <div class="lb-top">
        <span class="lb-file" title="${esc(item.file)}">${esc(item.file)}</span>
        <span class="chip ${status === "未匹配" ? "warn" : "ok"}">${status}</span>
      </div>
      <div class="lb-meta">${item.w}×${item.h}${item.seed != null ? ` · seed ${item.seed}` : ""} · ${esc(item.source || "未知")} · ${fmtDate(item.mtime)} · ${lb.index + 1}/${lb.items.length}</div>

      ${lb.exportMode ? "" : `
      <div class="lb-actions">
        ${code && !picked ? `<button class="btn tiny" data-act="lb-pick" data-code="${esc(code)}" data-file="${esc(item.file)}">设为定稿</button>` : ""}
        ${picked ? `<span class="chip ok">当前定稿</span>` : ""}
        ${item.attached ? `<button class="btn tiny ghost" data-act="lb-detach" data-file="${esc(item.file)}">移出镜头</button>` : ""}
      </div>

      <div class="lb-assign">
        <select id="lb-code" class="select">${shotOptions(code || "")}</select>
        <button class="btn tiny" data-act="lb-assign" data-file="${esc(item.file)}">归入此镜头</button>
      </div>`}

      <div class="lb-note ${lb.exportMode || item.contained ? "good" : "warn"}">
        ${lb.exportMode
          ? "这是当前定稿导出到 exports/final/ 的原图。"
          : item.contained
            ? "图内提示词包含至少一条当前台账提示词。"
            : "图内提示词未包含任何当前台账提示词（旧版或改写版）。"}
      </div>

      <h4>${lb.exportMode ? "定稿提示词" : "图内提示词"}
        <button class="btn tiny ghost" data-act="${lb.exportMode ? "copy-export" : "copy-embedded"}" data-file="${esc(item.file)}">复制</button>
      </h4>
      <pre class="lb-prompt">${esc(item.embedded || item.prompt || "（没有读取到内嵌提示词）")}</pre>
    </aside>`;
}

/* ------------------------------------------------------------------ */
/* story routing                                                       */
/* ------------------------------------------------------------------ */

function parseRoute() {
  const raw = location.hash.replace(/^#\/?/, "");
  if (!raw) return { story: null, tab: "shots", rest: "" };
  const parts = raw.split("/").filter(Boolean).map((s) => {
    try { return decodeURIComponent(s); } catch (_) { return s; }
  });
  return {
    story: parts[0] || null,
    tab: parts[1] || "shots",
    rest: parts.slice(2).join("/"),
  };
}

function validStory(id) {
  return !!(S.lib && S.lib.stories.some((s) => s.id === id));
}

function fallbackStory() {
  if (!S.lib || !S.lib.stories.length) return null;
  if (S.lib.default_story && validStory(S.lib.default_story)) return S.lib.default_story;
  return S.lib.stories[0].id;
}

async function refreshLibraryQuiet() {
  try {
    S.lib = await api("/api/library");
    const ids = new Set((S.lib.stories || []).map((s) => s.id));
    S.tabs = (S.tabs || []).filter((id) => ids.has(id));
    for (const id of Object.keys(S.tabRoutes)) {
      if (!ids.has(id)) delete S.tabRoutes[id];
    }
    renderStoryTabs();
    renderStorySelect();
    if (S.manager) renderManager();
    persistTabs();
  } catch (_) { /* ignore */ }
}

async function openRoute(route) {
  if (!S.lib || !S.lib.stories.length) {
    S.state = null;
    renderNoStories();
    return;
  }
  const sid = validStory(route.story) ? route.story : fallbackStory();
  if (!sid) { renderNoStories(); return; }
  if (!S.tabs.includes(sid)) S.tabs.push(sid);

  if (sid !== S.storyId || !S.state) {
    if (S.storyId && S.storyId !== sid) captureTabRoute(S.storyId);
    closeSizePicker();
    stopJobPolling();
    S.jobs = [];
    S.selectedCodes = new Set();
    S.storyId = sid;
    S.state = await api(`${storyBase(sid)}/state`);
    const stored = S.tabRoutes[sid] || {};
    S.editing = null;
    S.expanded = !!stored.expanded;
    S.promptMode = stored.promptMode ? { ...stored.promptMode } : {};
    S.anchors = null;
    S.anchorSel = null;
    S.anchorEditing = null;
    S.anchorSaving = false;
    S.anchorQuery = "";
    S.exportInfo = null;
    S.knowFile = null;
    S.query = stored.query || "";
    S.trayQuery = stored.trayQuery || "";
    S.onlyUnpicked = !!stored.onlyUnpicked;
  }

  S.tab = TABS.includes(route.tab) ? route.tab : "shots";

  if (S.tab === "shots") {
    if (route.rest && S.state.shots.some((s) => s.code === route.rest)) {
      S.selectedCode = route.rest;
    } else if (!S.selectedCode || !S.state.shots.some((s) => s.code === S.selectedCode)) {
      S.selectedCode = pickInitialShot();
    }
  } else if (S.tab === "anchors") {
    if (!S.anchors) await ensureAnchors();
    if (route.rest) {
      const n = parseInt(route.rest, 10);
      if (anchorSection(n)) S.anchorSel = n;
    }
  } else if (S.tab === "export") {
    if (!S.exportInfo) await ensureExport();
  } else if (S.tab === "knowledge") {
    if (!S.knowledge) await ensureKnowledge();
    if (route.rest) await loadKnowFile(route.rest);
  }

  await loadJobs();
  render();
  const stored = S.tabRoutes[sid] || {};
  if (stored.scrollTop) {
    requestAnimationFrame(() => {
      const view = $("#view");
      if (view) view.scrollTop = stored.scrollTop;
    });
  }
}

async function setTab(tab) {
  if (!TABS.includes(tab) || tab === S.tab) return;
  if (!(await leaveAllEdits())) return;
  closeSizePicker();
  S.tab = tab;
  try {
    if (tab === "anchors" && !S.anchors) await ensureAnchors();
    if (tab === "export" && !S.exportInfo) await ensureExport();
    if (tab === "knowledge" && !S.knowledge) await ensureKnowledge();
  } catch (err) {
    toast(err.message || String(err), "err");
  }
  render();
}

async function switchStory(sid) {
  if (!sid || sid === S.storyId) { renderStorySelect(); return; }
  if (!validStory(sid)) { renderStorySelect(); return; }
  if (!(await leaveAllEdits())) { renderStorySelect(); return; }
  closeSizePicker();
  captureTabRoute(S.storyId);
  if (!S.tabs.includes(sid)) S.tabs.push(sid);
  const route = S.tabRoutes[sid] || { tab: "shots", rest: "" };
  try {
    await openRoute({ story: sid, tab: route.tab || "shots", rest: route.rest || "" });
    refreshLibraryQuiet();
  } catch (err) {
    toast(err.message || String(err), "err");
    renderStorySelect();
  }
}

function renderNoStories() {
  renderStoryTabs();
  renderStorySelect();
  closeSizePicker();
  $("#stats").innerHTML = "";
  $("#paths").textContent = "还没有故事";
  $("#shot-list").innerHTML = `<div class="side-empty">还没有故事</div>`;
  $("#view").innerHTML = `
    <div class="empty big">
      <div class="empty-title">还没有故事</div>
      <p>每个故事都有独立的 structure.json、prompt-anchors.md、images/ 和 exports/。</p>
      <button class="btn primary" data-act="manage-stories">创建第一个故事</button>
    </div>`;
}

/* ------------------------------------------------------------------ */
/* actions                                                             */
/* ------------------------------------------------------------------ */

function findGroup(id) {
  return S.state.groups.find((g) => g.id === id);
}

function findLightboxItem(file) {
  return S.lb ? S.lb.items.find((i) => i.file === file) : null;
}

async function doPick(code, file) {
  S.state = await post(`${storyBase()}/pick`, { code, file });
  S.selectedCode = code;
  S.tab = "shots";
  closeLightbox();
  render();
  toast(`已把 ${file} 定为 ${code} 的定稿`);
}

async function doDetach(file) {
  S.state = await post(`${storyBase()}/assign`, { files: [file], code: null });
  closeLightbox();
  render();
  toast("已移出镜头");
}

async function doAssign(files, code) {
  S.state = await post(`${storyBase()}/assign`, { files, code });
  closeLightbox();
  render();
}

async function handleManagerAct(act, el) {
  if (act === "mg-close") { closeManager(); return; }
  if (act === "mg-create") {
    const input = $("#new-story-title");
    const title = input ? input.value.trim() : "";
    if (!title) { toast("先填写故事标题", "warn"); return; }
    try {
      const res = await post("/api/stories", { title });
      await refreshLibraryQuiet();
      closeManager();
      await openRoute({ story: res.story.id, tab: "shots", rest: "" });
      toast(`已创建故事「${title}」`);
    } catch (err) {
      toast(err.message || String(err), "err");
    }
    return;
  }
  if (act === "mg-open") {
    const sid = el.dataset.id;
    closeManager();
    if (sid !== S.storyId) await switchStory(sid);
    return;
  }
  if (act === "mg-copy") {
    openCopyStory(el.dataset.id);
    return;
  }
  if (act === "mg-rename") {
    S.manager.renaming = el.dataset.id;
    renderManager();
    return;
  }
  if (act === "mg-rename-cancel") {
    S.manager.renaming = null;
    renderManager();
    return;
  }
  if (act === "mg-rename-save") {
    const sid = el.dataset.id;
    const input = $("#rename-input");
    const title = input ? input.value.trim() : "";
    if (!title) { toast("标题不能为空", "warn"); return; }
    try {
      const meta = await patch(`/api/stories/${enc(sid)}`, { title });
      if (sid === S.storyId && S.state) {
        S.state.story = { ...(S.state.story || {}), ...meta };
      }
      await refreshLibraryQuiet();
      S.manager.renaming = null;
      renderManager();
      render();
      toast("已重命名");
    } catch (err) {
      toast(err.message || String(err), "err");
    }
    return;
  }
  if (act === "mg-archive") {
    const sid = el.dataset.id;
    const story = (S.lib.stories || []).find((s) => s.id === sid);
    if (!story) return;
    const ok = await showDialog({
      title: `归档故事「${story.title}」？`,
      body: `会把 <code>stories/${esc(sid)}/</code> 整个移到 <code>stories/_trash/</code>，不会删除图片。`
        + "<br>归档后可以在文件管理器里手动找回。",
      okText: "归档",
      danger: true,
    });
    if (!ok) return;
    try {
      const oldIdx = S.tabs.indexOf(sid);
      await del(`/api/stories/${enc(sid)}`);
      delete S.tabRoutes[sid];
      await refreshLibraryQuiet();
      if (sid === S.storyId) {
        const nextIdx = Math.max(0, Math.min(oldIdx, S.tabs.length - 1));
        const next = S.tabs[nextIdx] || S.tabs[0] || fallbackStory();
        S.state = null;
        S.storyId = null;
        closeManager();
        await openRoute({ story: next, tab: "shots", rest: "" });
      } else {
        renderManager();
        renderStoryTabs();
      }
      persistTabs();
      toast(`已归档「${story.title}」`);
    } catch (err) {
      toast(err.message || String(err), "err");
    }
  }
}

document.addEventListener("click", async (e) => {
  const el = e.target.closest("[data-act]");
  if (!el || el.disabled) return;
  const act = el.dataset.act;

  if (act === "dialog-ok") { closeDialog(true); return; }
  if (act === "dialog-cancel") { closeDialog(false); return; }
  if (["copy-close", "copy-preview", "copy-create"].includes(act)) {
    try { await handleCopyAct(act); }
    catch (err) { toast(err.message || String(err), "err"); }
    return;
  }
  if (act === "mg-close") { closeManager(); return; }
  if (act.startsWith("mg-")) {
    try { await handleManagerAct(act, el); }
    catch (err) { toast(err.message || String(err), "err"); }
    return;
  }

  try {
    if (act === "comfy-port") {
      await editComfyPort(el);
    } else if (act.startsWith("structure-")) {
      if (await leaveEdit()) await manageStructure(act.slice("structure-".length), el);
    } else if (act === "select-all-shots") {
      if (!S.state) return;
      const all = S.state.shots.length && S.selectedCodes.size === S.state.shots.length;
      S.selectedCodes = all ? new Set() : new Set(S.state.shots.map((s) => s.code));
      renderShotList();
      renderBatchBar();
    } else if (act === "batch-clear") {
      S.selectedCodes.clear();
      renderShotList();
      renderBatchBar();
    } else if (act === "batch-generate") {
      await doBatchGenerate();
    } else if (act === "select-shot") {
      if (S.editing && S.editing.code !== el.dataset.code) {
        if (!(await leaveEdit())) return;
      }
      S.tab = "shots";
      S.selectedCode = el.dataset.code;
      S.expanded = false;
      closeSizePicker();
      document.querySelectorAll('#shot-list [data-act="select-shot"]').forEach((item) => {
        item.classList.toggle("active", item.dataset.code === S.selectedCode);
      });
      renderView();
      syncHash();
      renderSizePicker();
    } else if (act === "story-tab") {
      await switchStory(el.dataset.story);
    } else if (act === "close-story-tab") {
      await closeStoryTab(el.dataset.story);
    } else if (act === "tab") {
      await setTab(el.dataset.tab);
    } else if (act === "goto-tray") {
      await setTab("tray");
    } else if (act === "goto-shot") {
      await setTab("shots");
      S.selectedCode = el.dataset.code;
      render();
    } else if (act === "edit-prompt") {
      startEdit(el.dataset.code);
    } else if (act === "cancel-edit") {
      if (!S.saving) cancelEdit();
    } else if (act === "save-prompt") {
      await savePrompt(el.dataset.code);
    } else if (act === "ask-delete") {
      await askDelete(el.dataset.code);
    } else if (act === "add-p") {
      await askAdd(el.dataset.code);
    } else if (act === "gen-size-open") {
      if (S.editing) return;
      openSizePicker(el.dataset.code, el);
    } else if (act === "gen-size") {
      const size = [Number(el.dataset.w), Number(el.dataset.h)];
      if (!validGenSize(size)) { toast("尺寸不合法", "warn"); return; }
      closeSizePicker();
      await doGenerate(el.dataset.code, size);
    } else if (act === "gen-size-custom") {
      const input = $("#size-custom-input");
      const size = parseSizeText(input ? input.value : "");
      if (!size) { toast("尺寸格式：宽×高，例如 1280×720", "warn"); return; }
      if (!validGenSize(size)) { toast("宽高需为 8 的倍数，范围 8–8192", "warn"); return; }
      closeSizePicker();
      await doGenerate(el.dataset.code, size);
    } else if (act === "gen-size-close") {
      closeSizePicker();
    } else if (act === "generate") {
      await doGenerate(el.dataset.code);
    } else if (act === "pick") {
      await doPick(el.dataset.code, el.dataset.file);
    } else if (act === "detach") {
      await doDetach(el.dataset.file);
    } else if (act === "zoom") {
      const scope = el.dataset.scope;
      const id = el.dataset.id;
      const file = el.dataset.file;
      if (scope === "shot") {
        const shot = S.state.shots.find((s) => s.code === id);
        if (!shot) return;
        const idx = shot.images.findIndex((i) => i.file === file);
        openLightbox(shot.images, idx < 0 ? 0 : idx, shot.code);
      } else {
        const g = findGroup(id);
        if (!g) return;
        const idx = g.files.findIndex((i) => i.file === file);
        openLightbox(g.files, idx < 0 ? 0 : idx, null);
      }
    } else if (act === "zoom-export") {
      const idx = Number(el.dataset.index) || 0;
      const items = exportItems().map((m) => ({
        file: m.file,
        w: m.width || 0,
        h: m.height || 0,
        seed: m.seed,
        source: m.source,
        mtime: 0,
        attached: null,
        contained: true,
        embedded: m.embedded_prompt || m.prompt || "",
      }));
      openLightbox(items, idx, null, true);
    } else if (act === "assign-group") {
      const g = findGroup(el.dataset.group);
      const sel = document.querySelector(`select[data-group="${el.dataset.group}"]`);
      const code = sel && sel.value;
      if (!g || !code) { toast("先选择一个镜头", "warn"); return; }
      await doAssign(g.files.map((f) => f.file), code);
      toast(`已归入 ${code}`);
    } else if (act === "copy-group") {
      const g = findGroup(el.dataset.group);
      if (g) copyText(g.prompt || "");
    } else if (act === "copy-prompt") {
      const shot = S.state.shots.find((s) => s.code === el.dataset.code);
      if (shot) copyText(shot.prompt);
    } else if (act === "copy-embedded") {
      const item = findLightboxItem(el.dataset.file);
      if (item) copyText(item.embedded || "");
    } else if (act === "copy-export") {
      const m = findExport(el.dataset.file);
      if (m) copyText(m.prompt || "");
    } else if (act === "prompt-mode") {
      S.promptMode[el.dataset.code] = el.dataset.mode;
      renderView();
    } else if (act === "toggle-expand") {
      S.expanded = !S.expanded;
      renderView();
    } else if (act === "rescan") {
      if (!(await leaveAllEdits())) return;
      el.disabled = true;
      S.state = await post(`${storyBase()}/rescan`, {});
      render();
      refreshLibraryQuiet();
      toast("已重新扫描");
    } else if (act === "export") {
      el.disabled = true;
      await doExport();
    } else if (act === "export-reveal" || act === "reveal") {
      await post(`${storyBase()}/reveal`, {});
      toast("已打开目录");
    } else if (act === "manage-stories") {
      openManager();
    } else if (act === "anchor-add") {
      if (!(await leaveAnchorEdit())) return;
      startAnchorAdd();
    } else if (act === "anchor-select") {
      if (!(await leaveAnchorEdit())) return;
      setAnchorSelection(Number(el.dataset.num));
    } else if (act === "anchor-edit") {
      if (!(await leaveAnchorEdit())) return;
      startAnchorEdit(Number(el.dataset.num));
    } else if (act === "anchor-cancel") {
      if (await leaveAnchorEdit()) render();
    } else if (act === "anchor-save") {
      await saveAnchor();
    } else if (act === "anchor-delete") {
      await askDeleteAnchor(Number(el.dataset.num));
    } else if (act === "anchor-copy") {
      const sec = anchorSection(Number(el.dataset.num));
      if (sec) copyText(sec.body);
    } else if (act === "anchor-reload") {
      if (!(await leaveAnchorEdit())) return;
      const keep = S.anchorSel;
      await ensureAnchors();
      if (keep != null && anchorSection(keep)) S.anchorSel = keep;
      render();
      toast("已重新读取锚点文件");
    } else if (act === "know-open") {
      el.disabled = true;
      await loadKnowFile(el.dataset.path);
      render();
    } else if (act === "know-copy") {
      if (S.knowFile) copyText(S.knowFile.content);
    } else if (act === "know-reveal") {
      await post("/api/knowledge/reveal", {});
      toast("已打开知识库目录");
    } else if (act === "know-refresh") {
      S.knowledge = null;
      await ensureKnowledge();
      render();
      toast("已刷新知识库列表");
    } else if (act === "lb-close") {
      closeLightbox();
    } else if (act === "lb-prev") {
      lbNav(-1);
    } else if (act === "lb-next") {
      lbNav(1);
    } else if (act === "lb-pick") {
      await doPick(el.dataset.code, el.dataset.file);
    } else if (act === "lb-detach") {
      await doDetach(el.dataset.file);
    } else if (act === "lb-assign") {
      const sel = $("#lb-code");
      const code = sel && sel.value;
      if (!code) { toast("先选择一个镜头", "warn"); return; }
      await doAssign([el.dataset.file], code);
      S.selectedCode = code;
      S.tab = "shots";
      render();
      toast(`已归入 ${code}`);
    }
  } catch (err) {
    toast(err.message || String(err), "err");
  } finally {
    if (act === "rescan" || act === "export" || act === "know-open") el.disabled = false;
  }
});

document.addEventListener("input", (e) => {
  const t = e.target;
  if (t.id === "anchor-body" && S.anchorEditing) {
    S.anchorEditing.body = t.value;
    const c = $("#anchor-char");
    if (c) c.textContent = `${t.value.length} 字符`;
  } else if (t.classList && t.classList.contains("prompt-input")) {
    if (S.editing) S.editing.text = t.value;
  } else if (t.id === "anchor-title" && S.anchorEditing) {
    S.anchorEditing.title = t.value;
  } else if (t.id === "search") {
    S.query = t.value;
    renderShotList();
  } else if (t.id === "only-unpicked") {
    S.onlyUnpicked = t.checked;
    renderShotList();
  } else if (t.id === "anchor-search") {
    S.anchorQuery = t.value;
    renderAnchorList();
  } else if (t.id === "tray-search") {
    const pos = t.selectionStart;
    S.trayQuery = t.value;
    renderTray();
    const again = $("#tray-search");
    if (again) {
      again.focus();
      try { again.setSelectionRange(pos, pos); } catch (_) { /* ignore */ }
    }
  }
});

document.addEventListener("submit", (e) => {
  if (e.target.id !== "comfy-port-form") return;
  e.preventDefault();
  closeDialog(true);
});

document.addEventListener("change", (e) => {
  if (e.target.id === "story-select") {
    switchStory(e.target.value);
  } else if (e.target.id === "comfy-profile") {
    S.comfyProfile = e.target.value;
    saveComfyProfile(S.comfyProfile);
    const profile = currentComfyProfile();
    toast(`生图工作流：${profile ? profile.label : S.comfyProfile}`);
  } else if (e.target.matches(".shot-check, .act-check")) {
    const { actId, code } = e.target.dataset;
    const codes = actId ? S.state.shots.filter((shot) => shot.act_id === actId).map((shot) => shot.code) : [code];
    for (const code of codes) {
      if (e.target.checked) S.selectedCodes.add(code);
      else S.selectedCodes.delete(code);
    }
    renderShotSelection();
    renderBatchBar();
  }
});

document.addEventListener("keydown", (e) => {
  if (S.dialog) {
    if (e.key === "Escape") {
      e.preventDefault();
      closeDialog(false);
    }
    return;
  }
  if (S.copy) {
    if (e.key === "Escape") {
      e.preventDefault();
      closeCopyStory();
      return;
    }
  }
  if (S.manager) {
    if (e.key === "Escape") {
      e.preventDefault();
      closeManager();
      return;
    }
    if (e.key === "Enter" && e.target.id === "new-story-title") {
      e.preventDefault();
      const btn = $('[data-act="mg-create"]');
      if (btn) btn.click();
      return;
    }
    if (e.key === "Enter" && e.target.id === "rename-input") {
      e.preventDefault();
      const btn = $('[data-act="mg-rename-save"]');
      if (btn) btn.click();
      return;
    }
  }
  if (S.sizePicker) {
    if (e.key === "Escape") {
      e.preventDefault();
      closeSizePicker();
      return;
    }
    if (e.key === "Enter" && e.target.id === "size-custom-input") {
      e.preventDefault();
      const btn = $('[data-act="gen-size-custom"]');
      if (btn) btn.click();
      return;
    }
  }
  if (S.editing) {
    if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
      e.preventDefault();
      savePrompt(S.editing.code);
      return;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      if (!S.saving) cancelEdit();
      return;
    }
  }
  if (S.anchorEditing) {
    if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
      e.preventDefault();
      saveAnchor();
      return;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      if (!S.anchorSaving) leaveAnchorEdit().then((ok) => { if (ok) render(); });
      return;
    }
  }
  if (!S.lb) return;
  if (e.key === "Escape") {
    closeLightbox();
    return;
  }
  const tag = (e.target.tagName || "").toLowerCase();
  if (tag === "input" || tag === "select" || tag === "textarea") return;
  if (e.key === "ArrowLeft") lbNav(-1);
  else if (e.key === "ArrowRight") lbNav(1);
});

window.addEventListener("resize", () => {
  if (S.sizePicker) closeSizePicker();
});

window.addEventListener("hashchange", async () => {
  if (!S.lib) return;
  const route = parseRoute();
  if (route.story === S.storyId && route.tab === S.tab) {
    if (route.tab === "shots" && route.rest && route.rest !== S.selectedCode) {
      S.selectedCode = route.rest;
      render();
    }
    return;
  }
  try {
    await openRoute(route);
  } catch (err) {
    toast(err.message || String(err), "err");
  }
});

/* ------------------------------------------------------------------ */
/* boot                                                                */
/* ------------------------------------------------------------------ */

(async function boot() {
  try {
    S.lib = await api("/api/library");
    S.comfyProfile = loadSavedComfyProfile();
    await refreshComfy();
    if (!S.lib.stories.length) {
      renderNoStories();
      return;
    }
    const stored = loadTabsState();
    S.tabs = ((stored && Array.isArray(stored.tabs)) ? stored.tabs : []).filter(validStory);
    S.tabRoutes = (stored && stored.routes && typeof stored.routes === "object") ? stored.routes : {};
    const ids = new Set(S.lib.stories.map((s) => s.id));
    for (const id of Object.keys(S.tabRoutes)) {
      if (!ids.has(id)) delete S.tabRoutes[id];
    }
    const route = parseRoute();
    if (!route.story && stored && validStory(stored.active)) route.story = stored.active;
    if (route.story && validStory(route.story) && !S.tabs.includes(route.story)) {
      S.tabs.push(route.story);
    }
    if (!S.tabs.length) {
      const fb = fallbackStory();
      if (fb) S.tabs.push(fb);
    }
    await openRoute(route);
  } catch (err) {
    $("#view").innerHTML = `<div class="empty big">
      <div class="empty-title">加载失败</div>
      <p>${esc(err.message)}</p>
      <p class="dim">请确认 server.py 仍在运行，然后刷新页面。</p>
    </div>`;
  }
})();
