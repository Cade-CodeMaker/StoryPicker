"use strict";

const TABS = ["shots", "dialogue", "tray", "anchors", "comic", "export", "knowledge"];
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
  shotProgress: "all",
  dialogueOverview: null,
  trayQuery: "",
  recentShot: new Map(),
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
  exportCheck: null,
  exportLettering: false,
  exportBusy: false,
  knowledge: null,
  knowFile: null,
  jobs: [],
  jobTimer: null,
  retryingJobs: new Set(),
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

function mergeState(previous, delta) {
  if (!delta.base) return delta;
  if (delta.base !== previous.revision) throw new Error("故事版本已变化，请刷新");
  const { base, ...state } = delta;
  for (const field of ["shots", "groups"]) {
    if (!state[field]) {
      state[field] = previous[field];
      continue;
    }
    const old = new Map(previous[field].map(row => [row.id, row]));
    state[field] = state[field].map(row =>
      Object.keys(row).length === 1 ? old.get(row.id) : { ...old.get(row.id), ...row });
  }
  return state;
}

const cachedStories = new Map();
async function readState(sid, previous = cachedStories.get(sid)) {
  const known = previous?.revision ? "&known=" + enc(previous.revision) : "";
  const data = await api(storyBase(sid) + "/state?compact=1" + known);
  return data.unchanged ? previous : data;
}

async function post(path, body = {}) {
  const sid = S.storyId;
  const previous = S.state;
  const edit = previous?.revision && path.startsWith(storyBase(sid) + "/") &&
    /\/(assign|pick|prompt|rescan|(add|move|update|delete)-(shot|act))$/.test(path);
  const data = await api(path, { method: "POST", body: edit ? { ...body, _base: previous.revision } : body });
  if (!edit) return data;
  if (sid !== S.storyId) throw new Error("已切换故事，保存结果将在下次打开时显示");
  if (previous !== S.state) {
    const latest = await readState(sid, S.state);
    if (sid !== S.storyId) throw new Error("已切换故事");
    return { ...latest, backup: data.backup, new_code: data.new_code };
  }
  return mergeState(previous, data);
}
const patch = (path, body = {}) => api(path, { method: "PATCH", body });
const del = (path) => api(path, { method: "DELETE" });

function readDraft(key, base) {
  try {
    const saved = JSON.parse(localStorage.getItem(`story-picker-draft:${JSON.stringify(key)}`));
    return saved?.base === JSON.stringify(base) ? saved.value : null;
  } catch (_) { return null; }
}

function writeDraft(key, base, value) {
  try {
    const storageKey = `story-picker-draft:${JSON.stringify(key)}`;
    if (value == null) localStorage.removeItem(storageKey);
    else localStorage.setItem(storageKey, JSON.stringify({ base: JSON.stringify(base), value }));
    return true;
  } catch (_) { return false; }
}

const ACTIVE_JOB = new Set(["submitting", "queued", "running", "fetching", "reconnecting"]);
const isActiveJob = (j) => !!j && ACTIVE_JOB.has(j.status);
const activeJob = (code) => (S.jobs || []).find((j) => j.code === code && isActiveJob(j));
const activeJobsText = (code) => {
  const jobs = (S.jobs || []).filter((j) => j.code === code && isActiveJob(j));
  return jobs.length ? `${jobStatusText(jobs[0])}${jobs.length > 1 ? ` · 共 ${jobs.length} 个任务` : ""}` : "";
};

function jobStatusText(job) {
  const label = { submitting: "提交中", queued: "排队中", running: "运行中", fetching: "取图中",
    reconnecting: `连接恢复中 · 第 ${job.retry_attempt} 次重试`,
    done: "已完成", error: "失败" }[job.status] || job.status;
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
  // Preserve the workspace of an existing browser tab. A new tab starts
  // from the most recently saved workspace in this browser.
  for (const name of ["sessionStorage", "localStorage"]) {
    try {
      const data = JSON.parse(window[name].getItem(TABS_STORE) || "null");
      if (data && Array.isArray(data.tabs)) return data;
    } catch (_) { /* Try the next storage if this one cannot be read. */ }
  }
  return null;
}

function persistTabs() {
  const data = JSON.stringify({
    tabs: S.tabs,
    routes: S.tabRoutes,
    active: S.tabs.includes(S.storyId) ? S.storyId : null,
  });
  for (const name of ["sessionStorage", "localStorage"]) {
    try { window[name].setItem(TABS_STORE, data); }
    catch (_) { /* The other store can still save the workspace. */ }
  }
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
    shotProgress: S.shotProgress,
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
  const sid = S.storyId;
  try {
    const data = await api(`${storyBase(sid)}/jobs`);
    if (S.storyId !== sid) return;
    S.jobs = data.jobs || [];
  } catch (err) {
    if (S.storyId === sid && $("#job-queue")?.open) $(".job-queue-status").textContent = err.message;
  }
  if (S.jobs.some(isActiveJob)) startJobPolling();
  renderJobQueue();
}

function renderJobQueue() {
  const active = S.jobs.filter(isActiveJob).length;
  const trigger = $("#jobs-button");
  if (trigger) {
    trigger.disabled = !S.storyId;
    trigger.textContent = active ? `生成队列 · ${active}` : "生成队列";
  }
  const queue = $("#job-queue");
  if (!queue?.open) return;
  const list = $(".job-queue-list", queue);
  const focused = document.activeElement;
  const filter = $("#jobs-filter").value;
  const jobs = S.jobs.filter((job) => filter === "all" || (filter === "active" ? isActiveJob(job) : job.status === filter));
  const shots = new Map(S.state.shots.map((shot) => [shot.code, shot]));
  const grouped = new Map();
  for (const job of jobs) {
    const key = job.batch_id || job.id;
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key).push(job);
  }
  $(".job-queue-story", queue).textContent = S.state.story?.title || S.storyId;
  list.innerHTML = jobs.length ? [...grouped.values()].map((group) => `
    <section class="job-group">
      ${group[0].batch_id ? `<h3>批量生成 · ${fmtDate(group[0].created_at)} · ${group[0].batch_total || group.length} 个镜头</h3>` : ""}
      ${group.map((job) => {
        const shot = shots.get(job.code);
        const file = shot && job.files.find((name) => shot.images.some((image) => image.file === name));
        return `<article class="job-row">
          <div>
            <strong>${esc(shot ? `${shot.label} · ${shot.title}` : job.title)}</strong>
            <div class="job-details">${esc(jobStatusText(job))}${job.files.length ? ` · ${job.files.length} 张` : ""}</div>
            ${job.error || job.warning ? `<div class="job-error">${esc(job.error || job.warning)}</div>` : ""}
          </div>
          <div class="job-actions">
            ${shot ? `<button class="btn tiny ghost" data-act="jobs-locate" data-job="${esc(job.id)}"
              data-code="${esc(job.code)}" data-file="${esc(file || "")}">${file ? "查看候选图" : "定位镜头"}</button>` : ""}
            ${job.can_recover ? `<button class="btn tiny primary" data-act="jobs-recover"
              title="只查询原任务并取回缺少的图片，不会提交生图" data-job="${esc(job.id)}"
              ${S.retryingJobs.has(job.id) ? "disabled" : ""}>重新获取结果</button>` : ""}
            ${shot && job.status === "error" ? `<button class="btn tiny" data-act="jobs-retry"
              title="使用当前提示词提交新的生图任务" data-job="${esc(job.id)}" ${S.retryingJobs.has(job.id) ? "disabled" : ""}>重新生成</button>` : ""}
          </div>
        </article>`;
      }).join("")}
    </section>`).join("") : `<p class="job-empty">${filter === "all" ? "当前故事还没有生成任务。" : "没有符合筛选的任务。"}</p>`;
  if (focused?.dataset?.job) {
    [...list.querySelectorAll("button")].find((button) => button.dataset.job === focused.dataset.job
      && button.dataset.act === focused.dataset.act && !button.disabled)?.focus({ preventScroll: true });
  }
}

async function retryGeneration(id, recover = false) {
  const original = S.jobs.find((job) => job.id === id && job.status === "error");
  if (!original || S.retryingJobs.has(id)) return;
  const sid = S.storyId;
  const status = $("#job-queue .job-queue-status");
  S.retryingJobs.add(id);
  status.textContent = recover ? "正在查询原任务…" : "正在重新提交…";
  renderJobQueue();
  try {
    const body = { code: original.code, count: Math.max(1, original.count - original.files.length),
      profile: original.profile };
    if (original.size_override && original.size) [body.width, body.height] = original.size;
    if (!original.files.length && original.seed != null) body.seed = original.seed;
    const { job } = recover
      ? await post(`${storyBase(sid)}/jobs/${enc(id)}/recover`)
      : await post(`${storyBase(sid)}/generate`, body);
    if (S.storyId !== sid) return;
    S.jobs = [job, ...S.jobs.filter(j => j.id !== job.id)];
    if (recover && job.batch_id) S.batchNotified.delete(job.batch_id);
    status.textContent = recover ? "已开始追踪原任务，未提交新生图请求。" : "新任务已加入队列。";
    startJobPolling();
    renderShotJobDots();
    renderJobStatusOnly();
  } catch (err) {
    status.textContent = err.message;
  } finally {
    S.retryingJobs.delete(id);
    renderJobQueue();
  }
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
    renderJobQueue();
    renderShotJobDots();
    let changed = false;
    const batchIds = new Set();
    for (const j of S.jobs) {
      const prev = old.get(j.id);
      if (!prev) continue;
      if (j.files.length > prev.files.length) changed = true;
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
      const previous = S.state;
      try {
        const state = await readState(sid, previous);
        if (sid === S.storyId && previous === S.state) S.state = state;
      } catch (_) { /* ignore */ }
      if (sid !== S.storyId) return;
      renderJobQueue();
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
  const sid = S.storyId;
  const body = { code, count: 1 };
  if (size) {
    body.width = size[0];
    body.height = size[1];
  }
  if (profile) body.profile = profile.id;
  const btn = document.querySelector(`[data-act="generate"][data-code="${code}"]`);
  if (btn) { btn.disabled = true; btn.textContent = "提交中…"; }
  try {
    const data = await post(`${storyBase(sid)}/generate`, body);
    if (S.storyId !== sid) return;
    if (data.job) {
      S.jobs = [data.job, ...(S.jobs || []).filter((j) => j.id !== data.job.id)];
      renderJobQueue();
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
  refreshLibraryQuiet();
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
            <code>${esc(s.id)}</code> · ${s.shots} 镜 / ${s.images ?? "…"} 图 / ${s.picked ?? "…"} 定稿 / ${s.anchors ?? 0} 锚点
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
        <p class="copy-note">会复制镜头台账、提示词锚点和镜头对白。新故事从 0 张图开始。旧画风前缀会自动检测。</p>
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

function syncPromptDraft(editing, clear = false) {
  return writeDraft([storyBase(), "prompt", editing.code], editing.orig,
    clear || editing.text === editing.orig ? null : editing.text);
}

function syncAnchorDraft(editing, clear = false) {
  const { num, title, body, origTitle, origBody, after } = editing;
  return writeDraft([storyBase(), "anchor", num], [origTitle, origBody],
    clear || (title === origTitle && body === origBody) ? null : { title, body, after });
}

function draftLabel(dirty, stored = true) {
  return !dirty ? "已同步" : stored ? "本机草稿 · 尚未提交" : "未提交 · 本机草稿保存失败";
}

async function guardEdit() {
  if (!S.editing) return true;
  const shot = S.state && S.state.shots.find((s) => s.code === S.editing.code);
  const orig = (shot && (shot.raw_prompt || shot.prompt)) || S.editing.orig;
  if (S.editing.text === orig) return true;
  if (syncPromptDraft(S.editing)) return true;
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
  if (S.saving) return false;
  if (!(await guardEdit())) return false;
  S.editing = null;
  return true;
}

async function leaveAnchorEdit() {
  const e = S.anchorEditing;
  if (!e) return true;
  if (S.anchorSaving) return false;
  if (e.title === e.origTitle && e.body === e.origBody) {
    S.anchorEditing = null;
    return true;
  }
  if (syncAnchorDraft(e)) {
    S.anchorEditing = null;
    return true;
  }
  const ok = await showDialog({
    title: "放弃未保存的锚点修改？",
    body: `${e.num == null ? "新锚点" : `锚点 §${e.num}`} 还没有写回 <b>anchors/</b>，离开后改动会丢失。`,
    okText: "放弃修改",
    cancelText: "继续编辑",
    danger: true,
  });
  if (ok) S.anchorEditing = null;
  return ok;
}

async function leaveAllEdits() {
  if (S.tab === "comic" && !(await Comic.flush())) return false;
  if (!(await leaveEdit())) return false;
  if (!(await leaveAnchorEdit())) return false;
  return true;
}

function startEdit(code) {
  const shot = S.state.shots.find((s) => s.code === code);
  if (!shot) return;
  const raw = shot.raw_prompt || shot.prompt || "";
  const draft = readDraft([storyBase(), "prompt", code], raw);
  S.editing = { code, text: draft ?? raw, orig: raw };
  S.expanded = false;
  renderView();
  const ta = $(".prompt-input");
  if (ta) {
    ta.focus();
    ta.setSelectionRange(ta.value.length, ta.value.length);
  }
}

async function cancelEdit() {
  if (!(await leaveEdit())) return;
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
  const edit = S.editing;
  const sid = S.storyId;
  const text = edit.text;
  const bad = validatePrompt(text);
  if (bad) { toast(bad, "warn"); return; }
  const orig = shot.raw_prompt || shot.prompt || "";
  if (text.replace(/\s+$/, "") === orig.replace(/\s+$/, "")) {
    syncPromptDraft(S.editing, true);
    S.editing = null;
    renderView();
    toast("提示词没有改动");
    return;
  }
  S.saving = true;
  renderView();
  try {
    const st = await post(`${storyBase(sid)}/prompt`, { code, prompt: text });
    writeDraft([storyBase(sid), "prompt", edit.code], edit.orig, null);
    if (S.storyId !== sid) return;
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
  const summary = storyById(S.storyId);
  if (summary && S.state?.story?.id === S.storyId) Object.assign(summary, S.state.stats);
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
    dialogue: "按镜头查看和修改对白",
    tray: "未分配的图片可按组归入镜头",
    anchors: "锚点写回本故事的 anchors/",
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
  const progress = $("#shot-progress");
  if (progress) progress.value = S.shotProgress;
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
      <p>锚点只在当前故事内生效，写回 <b>anchors/</b>。</p>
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
    if (action === "update-shot") await ensureAnchors();
    const inputs = action === "move-shot"
      ? `<label>目标幕 <select class="select" name="act_id">${options}</select></label>
         <label>目标位置 <input class="input" name="position" type="number" min="1" placeholder="留空移到末尾"></label>`
      : [["title", "标题"], ["size", "尺寸"], ["status", "状态"], ["style", "画风"], ["role", "角色"],
         ["story", "故事内容"], ["notes", "备注"]].map(([key, label]) =>
          `<label>${label}<textarea class="input" name="${key}">${esc(shot[key])}</textarea></label>`).join("");
    const fields = await showDialog({
      title: action === "move-shot" ? "移动镜头" : "编辑镜头资料",
      body: `<form id="structure-form" class="structure-fields">${inputs}${action === "update-shot" && S.anchors.sections.length ? `<fieldset><legend>引用锚点</legend>${S.anchors.sections.map(a =>
        `<label><input type="checkbox" name="anchor:${esc(a.src)}" ${shot.anchor_links.includes(a.src) ? "checked" : ""}> ${esc(a.title)}</label>`).join("")}</fieldset>` : ""}</form>`,
      form: true,
    });
    if (!fields) return;
    if (action === "move-shot") {
      body.act_id = fields.act_id;
      if (fields.position !== "") body.index = Number(fields.position) - 1;
    } else {
      body.anchor_links = S.anchors.sections.filter(a => fields["anchor:" + a.src]).map(a => a.src);
      for (const link of body.anchor_links) delete fields["anchor:" + link];
      body.panel = fields;
    }
  }
  S.state = await post(`${storyBase()}/${action}`, body);
  if (action === "add-shot") S.selectedCode = S.state.new_code;
  S.anchors = null;
  if (action.startsWith("move-")) renderOrder();
  else render();
  if (action === "add-shot") startEdit(S.selectedCode);
  toast("已保存");
}

function visibleShots() {
  const query = S.query.trim().toLowerCase();
  return (S.state?.shots || []).filter((shot) => {
    if (S.onlyUnpicked && shot.picked) return false;
    if (S.shotProgress === "no-candidates" && shot.images.length) return false;
    if (S.shotProgress === "review" && (shot.picked || !shot.images.length)) return false;
    if (S.shotProgress === "picked" && !shot.picked) return false;
    if (S.shotProgress === "layout" && !shotNeedsLayout(shot)) return false;
    return !query || `${shot.label} ${shot.code} ${shot.title} ${shot.status}`.toLowerCase().includes(query);
  });
}

function toggleShotSelection(shots) {
  const remove = shots.every((shot) => S.selectedCodes.has(shot.code));
  for (const { code } of shots) {
    if (remove) S.selectedCodes.delete(code);
    else S.selectedCodes.add(code);
  }
  renderShotSelection();
  renderBatchBar();
}

function renderShotList() {
  const el = $("#shot-list");
  if (!S.state) { el.innerHTML = `<div class="side-empty">加载中…</div>`; return; }
  const valid = new Set(S.state.shots.map((s) => s.code));
  S.selectedCodes = new Set([...S.selectedCodes].filter((code) => valid.has(code)));
  const q = S.query.trim().toLowerCase();
  const shots = visibleShots();
  let html = '<div class="structure-toolbar"><span>故事结构</span><button class="structure-icon" data-act="structure-add-act" title="新增幕" aria-label="新增幕">＋</button></div>';
  for (const act of S.state.acts) {
    const visible = shots.filter((x) => x.act_id === act.id);
    if ((q || S.onlyUnpicked || (S.shotProgress && S.shotProgress !== "all")) && !visible.length) continue;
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

function renderOrder() {
  if (S.tab !== "shots") return render();
  renderShotList();
  const shot = S.state.shots.find(s => s.code === S.selectedCode);
  const label = $("#view .code-big");
  if (shot && label) label.textContent = shot.label;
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
    // Preview the move without changing the authoritative order used by requests.
    const list = $("#shot-list");
    const node = list.querySelector(".dragging");
    const destination = drag.kind === "act" ? target.closest(".act-group") : target;
    if (node && destination) {
      const row = drag.kind === "act" ? node.closest(".act-group") : node;
      if (drag.kind === "shot" && !target.dataset.dragShot) {
        target.closest(".act-group").querySelector(".act-drop").before(row);
      } else if (after) destination.after(row);
      else destination.before(row);
    }
    S.state = await post(`${storyBase()}/move-${drag.kind}`, body);
    S.anchors = null;
    renderOrder();
    toast("顺序已更新");
  } catch (err) { renderSidebar(); toast(err.message || String(err), "err"); }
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
  const visible = visibleShots();
  const visibleCount = visible.filter((shot) => S.selectedCodes.has(shot.code)).length;
  const hidden = count - visibleCount;
  bar.hidden = S.tab !== "shots" || count === 0;
  const counter = $("#batch-count");
  if (counter) counter.textContent = count ? `已选 ${count} 个${hidden > 0 ? ` · ${hidden} 个未显示` : ""}` : "";
  const all = !!(S.state && S.state.shots.length && count === S.state.shots.length);
  const selAll = $('[data-act="select-all-shots"]');
  if (selAll) {
    selAll.textContent = all ? "取消全故事选择" : "选择全故事";
    selAll.disabled = !S.state?.shots.length;
  }
  const selVisible = $('[data-act="select-visible-shots"]');
  if (selVisible) {
    selVisible.textContent = visible.length && visibleCount === visible.length ? "取消当前结果选择" : "选择当前结果";
    selVisible.disabled = !visible.length;
  }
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
  const sid = S.storyId;
  const visibleCodes = new Set(visibleShots().map((shot) => shot.code));
  const hidden = codes.filter((code) => !visibleCodes.has(code)).length;
  if (hidden && !await showDialog({
    title: "生成所选镜头",
    body: `将提交 ${codes.length} 个镜头，其中 ${hidden} 个未显示在当前筛选结果里。`,
    okText: "全部提交",
  })) return;
  if (sid !== S.storyId) return;
  const body = { codes, count: 1 };
  if (profile) body.profile = profile.id;
  const btn = document.querySelector('[data-act="batch-generate"]');
  if (btn) {
    btn.disabled = true;
    btn.textContent = "提交中…";
  }
  try {
    const res = await post(`${storyBase(sid)}/generate-batch`, body);
    if (sid !== S.storyId) return;
    const jobs = res.jobs || [];
    for (const job of jobs) {
      S.jobs = [job, ...(S.jobs || []).filter((j) => j.id !== job.id)];
    }
    renderJobQueue();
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
  if (S.tab === "comic") return Comic.open($("#view"), storyBase());
  if (S.tab === "tray") renderTray();
  else if (S.tab === "dialogue") renderDialogueView();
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
        <button type="button" class="thumb-wrap zoom-thumb" data-act="zoom" data-scope="shot" data-id="${esc(shot.code)}" data-file="${esc(img.file)}" aria-label="查看候选图 ${esc(img.file)}">
          <img loading="lazy" src="${storyBase()}/thumb/${enc(img.file)}" alt="${esc(img.file)}">
          ${picked ? `<span class="badge ok">定稿</span>` : ""}
          ${img.attached === "manual" ? `<span class="badge manual">手动</span>` : ""}
        </button>
        <div class="card-body">
          <div class="image-name">
            <div class="file" title="${esc(img.file)}">${esc(img.file)}</div>
            <button class="btn tiny ghost" data-act="copy-filename" data-file="${esc(img.file)}">复制图片名</button>
          </div>
          <div class="meta">${img.w}×${img.h}${img.seed != null ? ` · seed ${img.seed}` : ""} · ${esc(img.source || "未知")} · ${fmtDate(img.mtime)}</div>
          <div class="card-actions">
            <button class="btn tiny ${picked ? "ok" : ""}" data-act="pick"
                    data-code="${esc(shot.code)}" data-file="${esc(img.file)}" ${picked ? "disabled" : ""}>
              ${picked ? "已定稿" : "设为定稿"}
            </button>
            <button class="btn tiny ghost" data-act="zoom" data-scope="shot" data-id="${esc(shot.code)}" data-file="${esc(img.file)}">生成信息</button>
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
        <button class="btn tiny" data-act="shot-dialogue" data-code="${esc(shot.code)}">编辑镜头对白</button>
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
            <details class="shot-actions-menu"><summary class="btn tiny ghost" aria-label="更多镜头操作">⋯</summary>
              <div>
                <button class="btn tiny ghost" data-act="structure-update-shot" data-code="${esc(shot.code)}">编辑资料</button>
                <button class="btn tiny ghost" data-act="structure-move-shot" data-code="${esc(shot.code)}">移动镜头</button>
                <button class="btn tiny ghost" data-act="add-p" data-code="${esc(shot.code)}">插入镜头</button>
                <button class="btn tiny danger ghost" data-act="ask-delete" data-code="${esc(shot.code)}">删除镜头</button>
              </div>
            </details>`}
        </div>
      </div>
      ${editing ? `
        <textarea class="prompt-input" data-code="${esc(shot.code)}" spellcheck="false" ${S.saving ? "disabled" : ""}
                  aria-label="编辑台账提示词">${esc(S.editing.text)}</textarea>
        <div class="editor-foot">
          <span class="editor-note"><span id="prompt-draft-status" role="status">${draftLabel(S.editing.text !== S.editing.orig)}</span> · Ctrl+S 保存</span>
          <button class="btn tiny ghost" data-act="discard-prompt" ${S.saving ? "disabled" : ""}>放弃草稿</button>
          <button class="btn tiny ghost" data-act="cancel-edit" ${S.saving ? "disabled" : ""}>关闭编辑</button>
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

function shotNeedsLayout(shot) {
  const dialogue = S.dialogueOverview?.[shot.code];
  return Boolean(shot.picked && dialogue?.items.length && !dialogue.laid_out.includes(shot.picked));
}

async function ensureDialogueOverview() {
  const sid = S.storyId;
  const data = await api(`${storyBase(sid)}/dialogue-overview`);
  if (S.storyId === sid) S.dialogueOverview = data.shots;
}

function refreshDialogueAfterSave() {
  if (S.tab === "dialogue" || S.shotProgress === "layout") {
    ensureDialogueOverview().then(() => {
      if (S.tab === "dialogue") renderDialogueView();
      if (S.shotProgress === "layout") {
        renderShotList();
        renderBatchBar();
      }
    }).catch((err) => toast(err.message, "err"));
  }
}

function renderDialogueView() {
  const shots = visibleShots();
  const rows = shots.map((shot) => {
    const items = S.dialogueOverview?.[shot.code]?.items || [];
    return `<article class="dialogue-overview-shot">
      <div class="dialogue-overview-head">
        <strong>${esc(shot.label)} · ${esc(shot.title)}</strong>
        <button class="btn tiny" data-act="shot-dialogue" data-code="${esc(shot.code)}">${items.length ? "编辑对白" : "添加对白"}</button>
        ${shot.picked ? `<button class="btn tiny ghost" data-act="dialogue-layout" data-code="${esc(shot.code)}"
          >${shotNeedsLayout(shot) ? "确认定稿排版" : "查看定稿排版"}</button>` : ""}
      </div>
      ${items.length ? `<ol>${items.map((item) => `<li>${esc(item.text)}</li>`).join("")}</ol>` : '<p class="job-empty">暂无对白</p>'}
    </article>`;
  }).join("");
  $("#view").innerHTML = `<div class="tray-head"><div class="tray-copy"><h2>镜头对白</h2></div></div>
    ${S.dialogueOverview ? rows || '<p class="job-empty">当前筛选没有镜头</p>' : '<p class="job-empty">正在读取镜头对白…</p>'}`;
}

function assignmentOptions(query = "", selected = "") {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const recent = S.recentShot.get(S.storyId);
  const matches = S.state.shots.filter((shot) => words.every((word) =>
    `${shot.label} ${shot.title} ${shot.act}`.toLowerCase().includes(word)));
  if (!words.length && recent) matches.sort((a, b) => Number(b.code === recent) - Number(a.code === recent));
  return '<option value="">选择镜头…</option>' + matches.map((shot) =>
    `<option value="${esc(shot.code)}" ${shot.code === selected ? "selected" : ""}>${esc(
      `${shot.label} · ${shot.title}${shot.code === recent ? " · 最近归入" : ""}`)}</option>`).join("");
}

async function chooseAssignment(count) {
  const sid = S.storyId;
  const values = await showDialog({
    title: count === 1 ? "归入镜头" : `归入 ${count} 张图`,
    okText: "归入",
    form: true,
    body: `<form id="shot-assignment-form" class="structure-fields">
      <label>搜索镜头<input class="input" id="assignment-query" placeholder="镜头编号、标题或幕" autofocus autocomplete="off"></label>
      <label>目标镜头<select id="assignment-target" class="select" name="code" required>${assignmentOptions()}</select></label>
    </form>`,
  });
  return sid === S.storyId && values ? values.code : null;
}

function renderTray() {
  const st = S.state.stats;
  const q = S.trayQuery.trim().toLowerCase();
  const groups = S.state.groups.filter((g) => !q || (g.prompt || "").toLowerCase().includes(q));

  let html = `
    <div class="tray-head">
      <div class="tray-copy">
        <h2>未匹配图片 <span class="pill">${st.unmatched}</span></h2>
        <p>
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
            <span class="dim">同一段图内提示词</span>${g.suggested ? `<span class="dim">建议镜头 · ${esc(S.state.shots.find(s => s.code === g.suggested)?.label || "")}</span>` : ""}
          </div>
          <div class="group-prompt" title="${esc(excerpt)}">${esc(excerpt)}</div>
          <div class="group-actions">
            <button class="btn tiny" data-act="assign-group" data-group="${g.id}">归入镜头</button>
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
  const draft = readDraft([storyBase(), "anchor", num], [sec.title, sec.body]);
  if (draft) Object.assign(S.anchorEditing, draft);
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
  const draft = readDraft([storyBase(), "anchor", null], ["", ""]);
  if (draft) Object.assign(S.anchorEditing, draft);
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
    syncAnchorDraft(e, true);
    S.anchorEditing = null;
    render();
    toast(`已写回 anchors/${res.backup ? ` · 备份 ${shortPath(res.backup)}` : ""}`);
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
    body: `将从 <b>anchors/</b> 删除「${esc(sec.title)}」。`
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
        <div class="chips"><span class="chip">写回 anchors/</span></div>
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
            <textarea id="anchor-body" class="prompt-input anchor-input" spellcheck="false" ${S.anchorSaving ? "disabled" : ""}
                      placeholder="可直接拼进提示词的英文正文；支持 Markdown 代码块。">${esc(e.body)}</textarea>
          </label>
        </div>
        <div class="editor-foot">
          <span class="editor-note"><span id="anchor-draft-status" role="status">${draftLabel(e.title !== e.origTitle || e.body !== e.origBody)}</span> · Ctrl+S 保存</span>
          <button class="btn tiny ghost" data-act="discard-anchor" ${S.anchorSaving ? "disabled" : ""}>放弃草稿</button>
          <button class="btn tiny ghost" data-act="anchor-cancel" ${S.anchorSaving ? "disabled" : ""}>关闭编辑</button>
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
        <p>把角色、衣装、场景、道具、画风等可复用片段沉淀成编号锚点，可在镜头资料中勾选要引用的锚点。</p>
        <button class="btn primary" data-act="anchor-add">＋ 新增第一个锚点</button>
      </div>`;
    return;
  }

  const refs = sec.ref_codes || [];
  const refHtml = refs.length
    ? `<div class="anchor-refs"><span>被引用</span>${refs.map((c) =>
        `<button class="ref-chip" data-act="goto-shot" data-code="${esc(c)}">${esc(c)}</button>`).join("")}</div>`
    : `<div class="anchor-refs"><span>引用</span><span class="dim">当前没有镜头引用 §${sec.num}</span></div>`;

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

function renderExportCheck() {
  const panel = $("#export-check");
  if (!panel) return;
  const check = S.exportCheck;
  const ready = check?.result;
  const blocking = ready?.issues.filter((issue) => issue.blocking) || [];
  const notices = ready?.issues.filter((issue) => !issue.blocking) || [];
  const rows = (issues) => `<ul class="review-issues">${issues.map((issue) => `
    <li>
      <span><strong>${esc(issue.label)} · ${esc(issue.title)}</strong> <span>${esc(issue.message)}</span></span>
      <button class="btn tiny ghost" data-act="export-fix" data-code="${esc(issue.code)}"
              data-file="${esc(issue.file || "")}" data-item="${esc(issue.itemId || "")}">
        ${issue.itemId ? "调整对白" : "定位镜头"}
      </button>
    </li>`).join("")}</ul>`;
  panel.innerHTML = `
    <div class="export-check-head">
      <h3>本次导出</h3>
      <label><input id="export-lettering" type="checkbox" ${S.exportLettering ? "checked" : ""}> 包含已保存的对白</label>
      <button class="btn tiny ghost" data-act="export-check" ${check?.loading ? "disabled" : ""}>重新检查</button>
      <button class="btn primary" data-act="export-run"
        ${ready?.picked && !blocking.length && !S.exportBusy ? "" : "disabled"}>
        ${S.exportBusy ? "导出中…" : "导出定稿"}
      </button>
    </div>
    <div role="status" class="export-check-status">
      ${check?.error ? esc(check.error) : ready
        ? `可选定稿 ${ready.picked} 张${S.exportLettering ? ` · ${ready.lettered} 张含对白` : ""}${blocking.length ? ` · ${blocking.length} 项待修复` : ""}`
        : "正在检查当前定稿…"}
    </div>
    ${blocking.length ? rows(blocking) : ""}
    ${notices.length ? `<details class="export-notices"><summary>${notices.length} 项提醒</summary>${rows(notices)}</details>` : ""}`;
}

async function refreshExportCheck({ preserveControl = false } = {}) {
  const sid = S.storyId;
  const request = { loading: true };
  S.exportCheck = request;
  if (!preserveControl) renderExportCheck();
  try {
    const result = await api(`${storyBase(sid)}/export-check?lettering=${Number(S.exportLettering)}`);
    if (S.exportCheck !== request) return;
    S.exportCheck = { result };
  } catch (err) {
    if (S.exportCheck !== request) return;
    S.exportCheck = { error: err.message };
  }
  if (sid !== S.storyId || S.tab !== "export") return;
  const refocus = document.activeElement?.id === "export-lettering";
  renderExportCheck();
  if (refocus) $("#export-lettering")?.focus();
}

async function doExport() {
  const sid = S.storyId;
  const result = S.exportCheck?.result;
  if (S.exportBusy || !result?.picked || result.issues.some((issue) => issue.blocking)) return;
  S.exportBusy = true;
  renderExportCheck();
  try {
    const r = await post(`${storyBase(sid)}/export`, { include_lettering: S.exportLettering });
    toast(`已导出 ${r.count} 张${r.lettered_count ? `，其中 ${r.lettered_count} 张含对白` : ""}`);
    if (S.storyId === sid) {
      S.exportInfo = null;
      if (S.tab === "export") await ensureExport();
    }
    refreshLibraryQuiet();
  } catch (err) {
    toast(err.message, "err");
    if (S.storyId === sid && S.tab === "export") await refreshExportCheck();
  } finally {
    S.exportBusy = false;
    if (S.tab === "export") renderExportView();
  }
}

function exportItems() {
  return (S.exportInfo && S.exportInfo.manifest) || [];
}

function findExport(file) {
  return exportItems().find((m) => m.file === file) || null;
}

function exportImageUrl(item) {
  return item.copied_to
    ? `${storyBase()}/export-image/${enc(item.copied_to)}`
    : `${storyBase()}/image/${enc(item.file)}`;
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
        <h2>定稿导出</h2>
        <p>${esc(S.exportInfo.dir)}</p>
      </div>
      <div class="export-actions">
        <button class="btn ghost" data-act="export-reveal">打开导出目录</button>
      </div>
    </div>
    <section id="export-check" class="export-check" aria-label="导出预检"></section>`;
  const renderWithCheck = (body) => {
    $("#view").innerHTML = head + body;
    renderExportCheck();
    if (!S.exportCheck) refreshExportCheck();
  };

  if (!items.length) {
    renderWithCheck(`
      <div class="empty big">
        <div class="empty-title">还没有导出内容</div>
      </div>`);
    return;
  }

  const cards = items.map((m, idx) => `
    <article class="card">
      <button type="button" class="thumb-wrap zoom-thumb" data-act="zoom-export" data-index="${idx}" data-file="${esc(m.file)}" aria-label="查看 ${esc(m.label)} 导出图">
        <img loading="lazy" src="${exportImageUrl(m)}" alt="${esc(m.file)}">
        <span class="badge ok">${m.lettered ? "已嵌字" : "定稿"}</span>
      </button>
      <div class="card-body">
        <div class="file"><span class="code-inline">${esc(m.label)}</span> ${esc(m.title)}</div>
        <div class="meta">${esc(m.file)}${m.seed ? ` · seed ${m.seed}` : ""}</div>
        <div class="card-actions">
          <button class="btn tiny ghost" data-act="goto-shot" data-code="${esc(m.code)}">定位镜头</button>
          <button class="btn tiny ghost" data-act="copy-export" data-file="${esc(m.file)}">复制提示词</button>
        </div>
      </div>
    </article>`).join("");

  renderWithCheck(`<h3 class="export-history-heading">上次导出 · ${items.length} 张</h3><div class="grid">${cards}</div>`);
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

function openLightbox(items, index, code, exportMode = false, trigger = document.activeElement) {
  if (!items || !items.length) return;
  const opener = S.lb?.opener || trigger;
  S.lb = {
    items,
    index: Math.max(0, Math.min(index, items.length - 1)),
    code: code || null,
    exportMode,
    opener,
    compare: null,
    actualSize: false,
    showLettering: false,
    previews: new Map(),
  };
  $("#lightbox").hidden = false;
  renderLightbox();
  $("#lightbox .lb-close")?.focus();
  syncLock();
}

function closeLightbox() {
  const opener = S.lb?.opener;
  const item = S.lb?.items[S.lb.index];
  S.lb = null;
  $("#lightbox").hidden = true;
  syncLock();
  if (opener?.isConnected) opener.focus({ preventScroll: true });
  else if (item && S.state) {
    document.querySelectorAll("#view .zoom-thumb").forEach((button) => {
      if (button.dataset.file === item.file) button.focus({ preventScroll: true });
    });
  }
}

function lbNav(delta) {
  if (!S.lb) return;
  const next = S.lb.index + delta;
  if (next < 0 || next >= S.lb.items.length) return;
  S.lb.index = next;
  renderLightbox();
}

function nextUnpickedShot(code) {
  const shots = S.state?.shots || [];
  const index = shots.findIndex((shot) => shot.code === code);
  return shots.slice(index + 1).find((shot) => !shot.picked && shot.images.length);
}

function moveReviewToNext(code) {
  const shot = nextUnpickedShot(code);
  if (!shot) { toast("后续镜头暂无待选候选图"); return; }
  const previous = S.lb;
  S.selectedCode = shot.code;
  render();
  openLightbox(shot.images, 0, shot.code);
  if (previous) {
    S.lb.actualSize = previous.actualSize;
    S.lb.showLettering = previous.showLettering;
    renderLightbox();
    $("#lightbox .lb-close")?.focus();
  }
}

function fillReviewPreview(lb, info, img) {
  const path = storyBase();
  const fullSize = lb.actualSize;
  const key = JSON.stringify([info.file, fullSize]);
  if (!lb.previews.has(key)) {
    if (lb.previews.size >= 4) lb.previews.delete(lb.previews.keys().next().value);
    lb.previews.set(key, api(`${path}/lettering?file=${enc(info.file)}`).then((saved) =>
      saved.items.length ? post(`${path}/lettering/preview`, {
        file: info.file, items: saved.items, full_size: fullSize,
      }) : null));
  }
  lb.previews.get(key).then((result) => {
    if (!img.isConnected || S.lb !== lb || !lb.showLettering) return;
    img.closest(".lb-pane").querySelector(".lb-frame-status").textContent = !result
      ? "本镜头没有已保存的对白"
      : result.overflow.length ? `${result.overflow.length} 段对白超出文字区` : "";
    if (result) img.src = `data:image/png;base64,${result.png}`;
  }).catch((err) => {
    lb.previews.delete(key);
    if (img.isConnected) img.closest(".lb-pane").querySelector(".lb-frame-status").textContent = err.message;
  });
}

function syncReviewScroll(source, target) {
  for (const [position, scrollSize, clientSize] of [
    ["scrollLeft", "scrollWidth", "clientWidth"], ["scrollTop", "scrollHeight", "clientHeight"],
  ]) {
    const range = source[scrollSize] - source[clientSize];
    if (range <= 0) continue;
    const next = Math.round(source[position] / range * (target[scrollSize] - target[clientSize]));
    if (Math.abs(target[position] - next) > 1) target[position] = next;
  }
}

function renderGeneration(item) {
  if (!item.generation) return '<div class="lb-inspector">正在读取生成信息…</div>';
  const { params = [], prompts = [] } = item.generation || {};
  const texts = prompts.length ? prompts : item.embedded ? [{ label: "图内文本", text: item.embedded }] : [];
  return `<details class="lb-inspector" open>
    <summary>生成参数与提示词</summary>
    ${params.length ? `<dl class="generation-params">${params.map(([key, value]) =>
      `<dt>${esc(key)}</dt><dd>${esc(String(value))}</dd>`).join("")}</dl>`
      : '<p class="lb-meta">未读取到更多生成参数。</p>'}
    ${texts.map((entry, i) => `<div class="lb-actions">
      <span class="lb-meta">${esc(entry.label)}</span>
      <button class="btn tiny ghost" data-act="copy-embedded" data-file="${esc(item.file)}" data-index="${i}">复制</button>
    </div><pre class="lb-prompt">${esc(entry.text)}</pre>`).join("") || '<p class="lb-meta">未读取到图内提示词。</p>'}
  </details>`;
}

function renderLightbox() {
  const lb = S.lb;
  if (!lb) return;
  const item = lb.items[lb.index];
  if (!lb.exportMode && !item.generation && lb.loading !== item) {
    lb.loading = item;
    api(storyBase() + "/image-details?file=" + enc(item.file)).then(details => {
      Object.assign(item, details);
      if (S.lb === lb && lb.items[lb.index] === item) {
        $("#lightbox .lb-inspector").outerHTML = renderGeneration(item);
      }
    }).catch(err => {
      if (S.lb === lb && lb.items[lb.index] === item) {
        $("#lightbox .lb-inspector").textContent = err.message;
      }
    }).finally(() => { if (lb.loading === item) lb.loading = null; });
  }
  const code = lb.code;
  const status = lb.exportMode
    ? "定稿导出"
    : item.attached === "manual" ? "手动归入" : item.attached === "auto" ? "自动匹配" : "未匹配";
  const picked = !lb.exportMode && code ? isPicked(code, item.file) : false;
  const reviewing = !lb.exportMode && !!code;
  const comparison = reviewing && lb.compare && lb.compare.file !== item.file;
  const panes = comparison ? [lb.compare, item] : [item];
  const focused = $("#lightbox").contains(document.activeElement) ? document.activeElement?.dataset?.act : "";
  const shot = reviewing ? S.state.shots.find((entry) => entry.code === code) : null;
  const next = reviewing && nextUnpickedShot(code);

  $("#lightbox").innerHTML = `
    <div class="lb-backdrop" data-act="lb-close"></div>
    <div class="lb-stage ${reviewing ? "review-stage" : ""}">
      <button class="lb-nav prev" aria-label="上一张" data-act="lb-prev" ${lb.index === 0 ? "disabled" : ""}>‹</button>
      <div class="lb-panes ${lb.actualSize && reviewing ? "actual-size" : ""}">
        ${panes.map((photo, i) => `<div class="lb-pane">
          ${comparison ? `<span class="lb-frame-label">${i === 0 ? "对照" : "当前"} · ${esc(photo.file)}</span>` : ""}
          <div class="lb-image-scroll" tabindex="${lb.actualSize ? "0" : "-1"}" aria-label="图片查看区域">
            <img src="${lb.exportMode ? exportImageUrl(photo) : `${storyBase()}/image/${enc(photo.file)}`}" alt="${esc(photo.file)}"
                 ${lb.actualSize && photo.w ? `style="width:${Number(photo.w)}px"` : ""}>
          </div>
          <span class="lb-frame-status" role="status">${lb.showLettering ? "正在生成对白预览…" : ""}</span>
        </div>`).join("")}
      </div>
      <button class="lb-nav next" aria-label="下一张" data-act="lb-next" ${lb.index === lb.items.length - 1 ? "disabled" : ""}>›</button>
      <button class="lb-close" aria-label="关闭预览" data-act="lb-close">×</button>
      ${reviewing ? `<nav class="review-strip" aria-label="候选图">
        ${lb.items.map((img, index) => `<button type="button" class="review-thumb" data-act="lb-photo" data-index="${index}"
          aria-pressed="${index === lb.index}" title="${esc(img.file)}">
          <img loading="lazy" src="${storyBase()}/thumb/${enc(img.file)}" alt="第 ${index + 1} 张 · ${esc(img.file)}">
        </button>`).join("")}
      </nav>` : ""}
    </div>
    <aside class="lb-side">
      <div class="lb-top">
        <span class="lb-file" title="${esc(item.file)}">${esc(shot ? `${shot.label} · ${shot.title}` : item.file)}</span>
        <span class="chip ${status === "未匹配" ? "warn" : "ok"}">${status}</span>
      </div>
      <div class="lb-meta">${item.w}×${item.h}${item.seed != null ? ` · seed ${item.seed}` : ""} · ${esc(item.source || "未知")} · ${fmtDate(item.mtime)} · ${lb.index + 1}/${lb.items.length}</div>

      ${lb.exportMode ? "" : `
      <div class="image-name">
        <span class="file" title="${esc(item.file)}">${esc(item.file)}</span>
        <button class="btn tiny ghost" data-act="copy-filename" data-file="${esc(item.file)}">复制图片名</button>
      </div>
      <div class="lb-actions">
        ${code ? '<button class="btn tiny" data-act="lb-lettering">编辑对白与排版</button>' : ""}
        ${code && !picked ? `<button class="btn tiny" data-act="lb-pick" data-code="${esc(code)}" data-file="${esc(item.file)}">设为定稿</button>` : ""}
        ${picked ? `<span class="chip ok">当前定稿</span>` : ""}
        ${next ? `<button class="btn tiny primary" data-act="lb-review-next">${picked ? "下一未定稿镜头" : "定稿并继续"}</button>` : ""}
        ${item.attached ? `<button class="btn tiny ghost" data-act="lb-detach" data-file="${esc(item.file)}">移出镜头</button>` : ""}
      </div>
      ${reviewing ? `<div class="lb-actions">
        <button class="btn tiny ghost" data-act="lb-preview" aria-pressed="${lb.showLettering}">${lb.showLettering ? "查看原图" : "查看带对白"}</button>
        <button class="btn tiny ghost" data-act="lb-actual" aria-pressed="${lb.actualSize}">${lb.actualSize ? "适应窗口" : "原图尺寸"}</button>
        ${lb.items.length > 1 ? `<button class="btn tiny ghost" data-act="lb-compare" aria-pressed="${!!lb.compare}">${lb.compare ? "结束对比" : "并排对比"}</button>` : ""}
      </div>` : ""}

      <div class="lb-assign">
        <button class="btn tiny ghost" data-act="lb-assign" data-file="${esc(item.file)}">${code ? "改归其他镜头" : "归入镜头"}</button>
      </div>`}

      <div class="lb-note ${lb.exportMode || item.contained ? "good" : "warn"}">
        ${lb.exportMode
          ? item.lettered ? "这是已嵌字的定稿导出图。" : "这是当前定稿的导出图。"
          : item.contained
            ? "图内提示词包含至少一条当前台账提示词。"
            : "图内提示词未包含任何当前台账提示词（旧版或改写版）。"}
      </div>

      ${lb.exportMode ? `<details class="lb-inspector"><summary>定稿提示词</summary>
      <div class="lb-actions">
        <button class="btn tiny ghost" data-act="copy-export" data-file="${esc(item.file)}">复制</button>
      </div>
      <pre class="lb-prompt">${esc(item.embedded || item.prompt || "（没有读取到内嵌提示词）")}</pre>
      </details>` : renderGeneration(item)}
    </aside>`;
  const root = $("#lightbox");
  const scrollers = root.querySelectorAll(".lb-image-scroll");
  if (comparison && lb.actualSize) {
    scrollers.forEach((frame, i) => frame.addEventListener("scroll", () => syncReviewScroll(frame, scrollers[1 - i])));
  }
  if (reviewing && lb.showLettering) {
    scrollers.forEach((frame, i) => fillReviewPreview(lb, panes[i], frame.querySelector("img")));
  }
  const activeThumb = root.querySelector('.review-thumb[aria-pressed="true"]');
  activeThumb?.scrollIntoView({ block: "nearest", inline: "nearest" });
  const keep = focused === "lb-photo" ? activeThumb
    : focused ? root.querySelector(`button[data-act="${focused}"]:not(:disabled)`) : null;
  keep?.focus({ preventScroll: true });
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

function initialStoryRoute(stored) {
  const requested = parseRoute();
  if (validStory(requested.story)) return requested;
  const story = validStory(stored?.active) ? stored.active : S.tabs[0] || fallbackStory();
  const route = S.tabRoutes[story];
  return { story, tab: route?.tab || "shots", rest: route?.rest || "" };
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

let routeVersion = 0;
async function openRoute(route) {
  const version = ++routeVersion;
  if (!S.lib || !S.lib.stories.length) {
    S.state = null;
    renderNoStories();
    return;
  }
  const sid = validStory(route.story) ? route.story : fallbackStory();
  if (!sid) { renderNoStories(); return; }
  if (!S.tabs.includes(sid)) S.tabs.push(sid);

  if (sid !== S.storyId || !S.state) {
    const state = await readState(sid);
    if (version !== routeVersion) return;
    if (S.storyId && S.storyId !== sid) {
      captureTabRoute(S.storyId);
      if (S.state) cachedStories.set(S.storyId, S.state);
      if (cachedStories.size > 6) cachedStories.delete(cachedStories.keys().next().value);
    }
    cachedStories.delete(sid);
    closeSizePicker();
    stopJobPolling();
    S.jobs = [];
    S.selectedCodes = new Set();
    S.storyId = sid;
    S.state = state;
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
    S.exportCheck = null;
    S.dialogueOverview = null;
    S.knowFile = null;
    S.query = stored.query || "";
    S.trayQuery = stored.trayQuery || "";
    S.onlyUnpicked = !!stored.onlyUnpicked;
    S.shotProgress = stored.shotProgress || (S.onlyUnpicked ? "unpicked" : "all");
  }

  S.tab = TABS.includes(route.tab) ? route.tab : "shots";
  if (S.tab === "export") S.exportCheck = null;
  if (S.tab === "dialogue" || S.shotProgress === "layout") {
    try { await ensureDialogueOverview(); } catch (err) { toast(err.message, "err"); }
  }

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

  if (version !== routeVersion) return;
  loadJobs().then(() => {
    if (version === routeVersion) {
      renderShotJobDots();
      renderJobStatusOnly();
    }
  });
  const scrollTop = S.tabRoutes[sid]?.scrollTop;
  render();
  if (scrollTop) {
    requestAnimationFrame(() => {
      const view = $("#view");
      if (view && sid === S.storyId) view.scrollTop = scrollTop;
    });
  }
}

async function setTab(tab) {
  if (!TABS.includes(tab) || tab === S.tab) return;
  if (!(await leaveAllEdits())) return;
  closeSizePicker();
  S.tab = tab;
  if (tab === "export") S.exportCheck = null;
  try {
    if (tab === "anchors" && !S.anchors) await ensureAnchors();
    if (tab === "dialogue") await ensureDialogueOverview();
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
      <p>每个故事都有独立的 structure.json、anchors/、images/ 和 exports/。</p>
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
  render();
  closeLightbox();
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
  S.recentShot.set(S.storyId, code);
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
  document.querySelectorAll(".shot-actions-menu[open]").forEach((menu) => {
    if (!menu.contains(e.target) || e.target.closest("button")) menu.open = false;
  });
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
    } else if (act === "select-all-shots" || act === "select-visible-shots") {
      if (S.state) toggleShotSelection(act === "select-all-shots" ? S.state.shots : visibleShots());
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
      if (!S.saving) await cancelEdit();
    } else if (act === "discard-prompt" || act === "discard-anchor") {
      if (!await showDialog({ title: "放弃本机草稿？", okText: "放弃草稿", danger: true })) return;
      if (act === "discard-prompt" && S.editing) {
        syncPromptDraft(S.editing, true);
        S.editing = null;
      } else if (act === "discard-anchor" && S.anchorEditing) {
        syncAnchorDraft(S.anchorEditing, true);
        S.anchorEditing = null;
      }
      render();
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
        openLightbox(shot.images, idx < 0 ? 0 : idx, shot.code, false, el);
      } else {
        const g = findGroup(id);
        if (!g) return;
        const idx = g.files.findIndex((i) => i.file === file);
        openLightbox(g.files, idx < 0 ? 0 : idx, null, false, el);
      }
    } else if (act === "zoom-export") {
      const idx = Number(el.dataset.index) || 0;
      const items = exportItems().map((m) => ({
        file: m.file,
        copied_to: m.copied_to,
        lettered: m.lettered,
        w: m.width || 0,
        h: m.height || 0,
        seed: m.seed,
        source: m.source,
        mtime: 0,
        attached: null,
        contained: true,
        embedded: m.embedded_prompt || m.prompt || "",
      }));
      openLightbox(items, idx, null, true, el);
    } else if (act === "assign-group") {
      const g = findGroup(el.dataset.group);
      if (!g) return;
      const code = await chooseAssignment(g.files.length);
      if (!code) return;
      await doAssign(g.files.map((f) => f.file), code);
      toast(`已归入 ${code}`);
    } else if (act === "copy-group") {
      const g = findGroup(el.dataset.group);
      if (g) copyText(g.prompt || "");
    } else if (act === "copy-prompt") {
      const shot = S.state.shots.find((s) => s.code === el.dataset.code);
      if (shot) copyText(shot.prompt);
    } else if (act === "copy-filename") {
      copyText(el.dataset.file);
    } else if (act === "copy-embedded") {
      const item = findLightboxItem(el.dataset.file);
      if (item) copyText(item.generation?.prompts?.[el.dataset.index]?.text || item.embedded || "");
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
      if (S.tab === "comic") $("#view").replaceChildren();
      render();
      refreshLibraryQuiet();
      toast("已重新扫描");
    } else if (act === "jobs-open") {
      if (!S.storyId) return;
      const queue = $("#job-queue");
      $(".job-queue-status", queue).textContent = "";
      queue.showModal();
      renderJobQueue();
      await loadJobs();
    } else if (act === "jobs-close") {
      $("#job-queue").close();
    } else if (act === "jobs-refresh") {
      await loadJobs();
    } else if (act === "jobs-retry" || act === "jobs-recover") {
      await retryGeneration(el.dataset.job, act === "jobs-recover");
    } else if (act === "jobs-locate") {
      const shot = S.state.shots.find((shot) => shot.code === el.dataset.code);
      if (!shot) return;
      $("#job-queue").close();
      if (!(await leaveAllEdits())) return;
      S.tab = "shots";
      S.selectedCode = shot.code;
      render();
      const idx = shot.images.findIndex((img) => img.file === el.dataset.file);
      if (idx >= 0) openLightbox(shot.images, idx, shot.code);
    } else if (act === "export") {
      await setTab("export");
    } else if (act === "export-check") {
      await refreshExportCheck();
    } else if (act === "export-run") {
      await doExport();
    } else if (act === "export-fix") {
      const shot = S.state.shots.find((shot) => shot.code === el.dataset.code);
      if (!shot) return;
      const image = shot.images.find((item) => item.file === el.dataset.file);
      if (image && el.dataset.item) {
        const base = storyBase();
        await openLetteringEditor(base, { image, itemId: el.dataset.item, onSave: refreshExportCheck },
          () => storyBase() === base && S.tab === "export");
        return;
      }
      await setTab("shots");
      if (S.tab !== "shots") return;
      S.selectedCode = shot.code;
      render();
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
    } else if (act === "lb-photo") {
      lbNav(Number(el.dataset.index) - S.lb.index);
    } else if (act === "lb-compare") {
      const lb = S.lb;
      if (lb.compare) lb.compare = null;
      else {
        lb.compare = lb.items[lb.index];
        lb.index += lb.index < lb.items.length - 1 ? 1 : -1;
      }
      renderLightbox();
    } else if (act === "lb-preview" || act === "lb-actual") {
      const prop = act === "lb-preview" ? "showLettering" : "actualSize";
      S.lb[prop] = !S.lb[prop];
      renderLightbox();
    } else if (act === "lb-review-next") {
      const review = S.lb;
      const item = review.items[review.index];
      const sid = S.storyId;
      el.disabled = true;
      try {
        if (!isPicked(review.code, item.file)) {
          const state = await post(`${storyBase(sid)}/pick`, { code: review.code, file: item.file });
          if (sid !== S.storyId) return;
          S.state = state;
        }
        if (S.lb === review) moveReviewToNext(review.code);
      } finally {
        el.disabled = false;
      }
    } else if (act === "lb-lettering") {
      const item = S.lb?.items[S.lb.index];
      if (item) {
        const base = storyBase();
        const review = S.lb;
        await openLetteringEditor(base, { image: item, onSave: () => {
          review.previews.clear();
          if (S.lb === review && review.showLettering) renderLightbox();
          refreshDialogueAfterSave();
        } }, () => storyBase() === base &&
          S.lb?.items[S.lb.index]?.file === item.file && !S.lb.exportMode);
      }
    } else if (act === "shot-dialogue" || act === "dialogue-layout") {
      const base = storyBase();
      const code = el.dataset.code;
      const tab = S.tab;
      const shot = S.state.shots.find((shot) => shot.code === code);
      const image = shot?.images.find((img) => img.file === shot.picked);
      if (act === "dialogue-layout" && !image) return;
      const scope = act === "dialogue-layout" ? { image } : { code };
      await openLetteringEditor(base, { ...scope, onSave: refreshDialogueAfterSave }, () =>
        storyBase() === base && S.tab === tab && (tab === "dialogue" || S.selectedCode === code));
    } else if (act === "lb-pick") {
      await doPick(el.dataset.code, el.dataset.file);
    } else if (act === "lb-detach") {
      await doDetach(el.dataset.file);
    } else if (act === "lb-assign") {
      const code = await chooseAssignment(1);
      if (!code) return;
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
    const edit = S.anchorEditing;
    edit.body = t.value;
    $("#anchor-draft-status").textContent = draftLabel(edit.title !== edit.origTitle || edit.body !== edit.origBody, syncAnchorDraft(edit));
    const c = $("#anchor-char");
    if (c) c.textContent = `${t.value.length} 字符`;
  } else if (t.classList && t.classList.contains("prompt-input")) {
    if (S.editing) {
      S.editing.text = t.value;
      $("#prompt-draft-status").textContent = draftLabel(t.value !== S.editing.orig, syncPromptDraft(S.editing));
    }
  } else if (t.id === "anchor-title" && S.anchorEditing) {
    const edit = S.anchorEditing;
    edit.title = t.value;
    $("#anchor-draft-status").textContent = draftLabel(edit.title !== edit.origTitle || edit.body !== edit.origBody, syncAnchorDraft(edit));
  } else if (t.id === "search") {
    S.query = t.value;
    renderShotList();
    renderBatchBar();
    if (S.tab === "dialogue") renderDialogueView();
  } else if (t.id === "anchor-search") {
    S.anchorQuery = t.value;
    renderAnchorList();
  } else if (t.id === "assignment-query") {
    const select = $("#assignment-target");
    const value = select.value;
    select.innerHTML = assignmentOptions(t.value, value);
    if (select.options.length === 2 && !select.value) select.selectedIndex = 1;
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
  if (!["comfy-port-form", "shot-assignment-form"].includes(e.target.id)) return;
  e.preventDefault();
  closeDialog(true);
});

document.addEventListener("change", (e) => {
  if (e.target.id === "shot-progress") {
    const progress = e.target.value;
    const sid = S.storyId;
    const apply = () => {
      if (sid !== S.storyId || e.target.value !== progress) return;
      S.shotProgress = progress;
      S.onlyUnpicked = progress === "unpicked";
      renderShotList();
      renderBatchBar();
      if (S.tab === "dialogue") renderDialogueView();
      captureTabRoute();
      persistTabs();
    };
    if (progress === "layout") {
      ensureDialogueOverview().then(apply).catch((err) => {
        if (sid === S.storyId && e.target.value === progress) syncSideInputs();
        toast(err.message, "err");
      });
    } else apply();
  } else if (e.target.id === "jobs-filter") {
    renderJobQueue();
  } else if (e.target.id === "export-lettering") {
    S.exportLettering = e.target.checked;
    const run = $('[data-act="export-run"]');
    if (run) run.disabled = true;
    refreshExportCheck({ preserveControl: true });
  } else if (e.target.id === "story-select") {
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
  if (document.getElementById("lettering-editor")?.open || document.getElementById("job-queue")?.open) return;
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
    if ((e.ctrlKey || e.metaKey) && (e.key === "Enter" || e.key.toLowerCase() === "s")) {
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
    if ((e.ctrlKey || e.metaKey) && (e.key === "Enter" || e.key.toLowerCase() === "s")) {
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
  if (e.key === "Tab") {
    const controls = [...$("#lightbox").querySelectorAll("button:enabled, select, summary, [tabindex='0']")]
      .filter((element) => element.getClientRects().length);
    const boundary = e.shiftKey ? controls[0] : controls.at(-1);
    if (!$("#lightbox").contains(e.target) || e.target === boundary) {
      e.preventDefault();
      (e.shiftKey ? controls.at(-1) : controls[0])?.focus();
    }
    return;
  }
  if (tag === "input" || tag === "select" || tag === "textarea") return;
  if (e.target.closest?.(".lb-image-scroll")) return;
  if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
    e.preventDefault();
    lbNav(e.key === "ArrowLeft" ? -1 : 1);
  }
});

window.addEventListener("resize", () => {
  if (S.sizePicker) closeSizePicker();
});

window.addEventListener("pagehide", () => {
  if (!S.storyId || !S.state) return;
  captureTabRoute();
  persistTabs();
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
    if (S.tab === "comic" && !(await Comic.flush())) {
      syncHash();
      return;
    }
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
    S.lib = await api("/api/library?compact=1");
    S.comfyProfile = loadSavedComfyProfile();
    refreshComfy();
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
    await openRoute(initialStoryRoute(stored));
  } catch (err) {
    $("#view").innerHTML = `<div class="empty big">
      <div class="empty-title">加载失败</div>
      <p>${esc(err.message)}</p>
      <p class="dim">请确认 server.py 仍在运行，然后刷新页面。</p>
    </div>`;
  }
})();
