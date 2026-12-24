"use strict";

/*
 * Вкладка «Аукцион».
 *
 * Данные идут без ключей через открытый веб-API lunar-zone.ru
 * (web-api/auction/live, регион RU). Запросы выполняет нативный мост
 * Stalzone.exe (WinHTTP): страница живёт на https://stalzone.app и не может
 * обращаться к API напрямую из-за CORS.
 */
(() => {
  const CATALOG = window.AUCTION_CATALOG || { version: "none", groups: [], cats: [], ranks: [], items: [] };
  const GROUPS = Array.isArray(CATALOG.groups) ? CATALOG.groups : [];
  const CATS = Array.isArray(CATALOG.cats) ? CATALOG.cats : [];
  const RAW_ITEMS = Array.isArray(CATALOG.items) ? CATALOG.items : [];

  const STORE_KEY = "stalzone_auction_v1";
  const SORT_KEY = "stalzone_auction_sorts_v1";
  const DETAIL_TAB_KEY = "stalzone_auction_detail_tab_v1";
  const PAGE = 200; // максимум API для lots и history
  const VERIFY_LOTS = 20; // столько лотов достаточно, чтобы подтвердить торговлю и увидеть качества
  const VERIFY_HISTORY = 50; // для артефактов без активных лотов — качество из истории
  const NEG_TTL = 24 * 60 * 60 * 1000; // «не торгуется» перепроверяем раз в сутки
  const CATALOG_PAGE = 60; // сколько строк каталога рисуем за раз
  const MAX_CHART_POINTS = 600;
  const AUTO_VERIFY_LIMIT = 2;
  const AUTO_REFRESH_MS = 15000; // автообновление открытого предмета
  const MIN_GAP = 250; // минимальная пауза между запусками запросов
  const GOLD = "#f4c025";

  /* ---------------- справочник предметов ---------------- */

  const GROUP_INDEX = new Map(GROUPS.map((entry, index) => [String(entry[0]), index]));

  function cleanCatLabel(label, path) {
    if (path === "other/armor_motif") return "Мотивы брони";
    if (path === "other/skins") return "Скины";
    if (!label || String(label).includes("/")) return "Прочее";
    return String(label);
  }

  const CATEGORIES = CATS.map((entry) => {
    const path = String(entry[0] ?? "");
    const groupKey = String(entry[1] ?? "");
    const group = GROUP_INDEX.has(groupKey) ? GROUP_INDEX.get(groupKey) : Math.max(0, GROUPS.length - 1);
    return { path, group, label: cleanCatLabel(entry[2], path) };
  });

  const ITEMS = [];
  const ITEM_BY_ID = new Map();
  for (const row of RAW_ITEMS) {
    if (!Array.isArray(row) || row.length < 4) continue;
    const id = String(row[0]);
    if (!id || ITEM_BY_ID.has(id)) continue;
    const cat = CATEGORIES[Number(row[2])] || { label: "Прочее", group: Math.max(0, GROUPS.length - 1) };
    const item = {
      id,
      name: String(row[1] ?? id),
      cat: Number(row[2]) || 0,
      rank: Number(row[3]) || 0,
      catLabel: cat.label,
      group: cat.group,
      groupLabel: GROUPS[cat.group] ? String(GROUPS[cat.group][1]) : "Прочее"
    };
    ITEMS.push(item);
    ITEM_BY_ID.set(id, item);
  }

  const ARTIFACT_GROUP = Math.max(0, GROUPS.findIndex((entry) => entry[0] === "artefact"));
  const isArtifact = (item) => !!item && item.group === ARTIFACT_GROUP;

  // Предметы, по которым на продакшн-API уже были подтверждены лоты или продажи.
  // Это стартовый набор: остальные предметы каталога добавляются после проверки через API.
  const SEEDS = ["jkq7", "9n7z", "gy06", "g00n", "0r2g1"];

  // Качество артефактов из additional.qlt (0..5). Если поля нет — предмет обычный (0).
  const QUALITY = [
    { name: "Обычный", color: "#9fb0bd", hint: "qlt 0 · базовое качество" },
    { name: "Необычный", color: "#54c08a", hint: "qlt 1" },
    { name: "Особый", color: "#4aa8ff", hint: "qlt 2" },
    { name: "Редкий", color: "#a878ff", hint: "qlt 3" },
    { name: "Исключительный", color: "#ff9f43", hint: "qlt 4" },
    { name: "Легендарный", color: "#ff5d6c", hint: "qlt 5" }
  ];

  // Ранг остальных предметов в базе игры (поле color в stalzone-database).
  const RANK_LABELS = ["Без ранга", "Новичок", "Сталкер", "Ветеран", "Мастер", "Легенда"];

  const GROUP_COLORS = {
    artefact: ["#ffe27a", "#e0a800"],
    weapon: ["#ffb199", "#e2563d"],
    armor: ["#9cc9ff", "#3f7fe0"],
    backpacks: ["#8be9d0", "#1f9e8a"],
    containers: ["#c6b2ff", "#7a5cf0"],
    attachment: ["#9ee7ff", "#2c9fd6"],
    bullet: ["#ffd29d", "#e08a2e"],
    grenade: ["#ff9d9d", "#c93c3c"],
    device: ["#b7f2a1", "#4caf50"],
    supply: ["#d9f58a", "#8bbf1f"],
    medicine: ["#8ff0b5", "#22a35a"],
    weapon_modules: ["#d5b8ff", "#8c5be0"],
    misc: ["#b9c7d1", "#65798a"],
    other: ["#c0ccd6", "#586b7a"]
  };

  const FALLBACK_COLORS = ["#c6d3dc", "#5b7080"];

  /* ---------------- мелкие помощники ---------------- */

  const elById = (id) => document.getElementById(id);
  const esc = (value) =>
    String(value ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
  const norm = (text) => String(text ?? "").toLowerCase().replace(/ё/g, "е").trim();
  const pad2 = (n) => String(n).padStart(2, "0");
  const clock = (ms) => {
    const d = new Date(ms);
    return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  };
  const clockSec = (ms) => {
    const d = new Date(ms);
    return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  };
  const roundClamp = (value, min, max) => Math.min(max, Math.max(min, value));

  // Источник всегда публичный: открытый веб-API lunar-zone.ru, без ключей.
  const isPublicSource = () => true;
  // Подчищаем настройку выбора источника, оставшуюся от старых версий.
  try {
    localStorage.removeItem("stalzone_auction_source_v1");
  } catch {
    /* ignore */
  }

  // Вкладка внутри открытого предмета: «Активные лоты» или «История продаж».
  function loadDetailTab() {
    try {
      return localStorage.getItem(DETAIL_TAB_KEY) === "history" ? "history" : "lots";
    } catch {
      return "lots";
    }
  }
  let detailTab = loadDetailTab();
  function setDetailTab(tab) {
    const next = tab === "history" ? "history" : "lots";
    if (next === detailTab) return;
    detailTab = next;
    try {
      localStorage.setItem(DETAIL_TAB_KEY, next);
    } catch {
      /* ignore */
    }
    hideTip();
    const detailEl = elById("auc-detail");
    if (detailEl && typeof detailEl.scrollIntoView === "function") {
      const rect = detailEl.getBoundingClientRect();
      if (rect.top < 0) detailEl.scrollIntoView({ block: "start" });
    }
    renderDetail();
  }

  // Сортировка таблиц лотов и продаж (сохраняется между запусками).
  const SORT_DEFAULTS = {
    lots: { key: "unit", dir: "asc" },
    sales: { key: "time", dir: "desc" }
  };
  const SORT_DIR = {
    lots: { unit: "asc", total: "asc", amount: "asc", qlt: "asc", bid: "asc", start: "asc", end: "asc" },
    sales: { time: "desc", amount: "desc", unit: "desc", total: "desc", qlt: "asc" }
  };
  const SORT_KEYS = {
    lots: new Set(["unit", "total", "amount", "qlt", "bid", "start", "end"]),
    sales: new Set(["time", "amount", "unit", "total", "qlt"])
  };
  function loadSorts() {
    const out = { lots: { ...SORT_DEFAULTS.lots }, sales: { ...SORT_DEFAULTS.sales } };
    try {
      const saved = JSON.parse(localStorage.getItem(SORT_KEY) || "null");
      for (const table of ["lots", "sales"]) {
        const raw = saved && saved[table];
        if (raw && SORT_KEYS[table].has(raw.key) && (raw.dir === "asc" || raw.dir === "desc")) {
          out[table] = { key: raw.key, dir: raw.dir };
        }
      }
    } catch {
      /* ignore */
    }
    return out;
  }
  const sorts = loadSorts();
  function saveSorts() {
    try {
      localStorage.setItem(SORT_KEY, JSON.stringify(sorts));
    } catch {
      /* ignore */
    }
  }
  function toggleSort(table, key) {
    if (!SORT_KEYS[table] || !SORT_KEYS[table].has(key)) return;
    const cur = sorts[table];
    if (cur.key === key) cur.dir = cur.dir === "asc" ? "desc" : "asc";
    else {
      cur.key = key;
      cur.dir = SORT_DIR[table][key] || "asc";
    }
    saveSorts();
    renderDetail();
  }

  function isAuctionActive() {
    if (typeof state !== "undefined" && state && state.activeTab && state.activeTab !== "auction") return false;
    const view = document.getElementById("view-auction");
    if (view && !view.classList.contains("active")) return false;
    return true;
  }

  function groupColors(item) {
    const key = GROUPS[item.group] ? String(GROUPS[item.group][0]) : "";
    return GROUP_COLORS[key] || FALLBACK_COLORS;
  }

  function initialOf(name) {
    const trimmed = String(name || "").trim();
    return trimmed ? trimmed[0].toUpperCase() : "?";
  }

  function rankLabel(rank) {
    return RANK_LABELS[rank] || "Без ранга";
  }

  function unitText(value) {
    return `${fmt(round2(value))} ₽/шт`;
  }

  function shortMoney(value) {
    const abs = Math.abs(value);
    if (abs >= 1e9) return `${fmt(round2(value / 1e9))} млрд`;
    if (abs >= 1e6) return `${fmt(round2(value / 1e6))} млн`;
    if (abs >= 1e3) return `${fmt(Math.round(value / 100) / 10)} тыс.`;
    return fmt(round2(value));
  }

  function fmtDate(ms, withTime = true) {
    const d = new Date(ms);
    if (Number.isNaN(d.getTime())) return "—";
    const date = `${pad2(d.getDate())}.${pad2(d.getMonth() + 1)}`;
    const year = d.getFullYear() !== new Date().getFullYear() ? `.${String(d.getFullYear()).slice(2)}` : "";
    return withTime ? `${date}${year} ${pad2(d.getHours())}:${pad2(d.getMinutes())}` : `${date}${year}`;
  }

  function agoLabel(ms, nowMs = Date.now()) {
    if (!ms) return "";
    const diff = nowMs - ms;
    if (diff < 0) return "только что";
    if (diff < 60000) return "только что";
    const mins = Math.floor(diff / 60000);
    if (mins < 60) return `${mins} мин назад`;
    const hours = Math.floor(mins / 60);
    if (hours < 24) return `${hours} ч назад`;
    const days = Math.floor(hours / 24);
    if (days < 30) return `${days} дн назад`;
    return fmtDate(ms, false);
  }

  // Обратный отсчёт с секундами: 1 д 04:12:09 или 04:12:09.
  function leftLabel(endMs, nowMs = Date.now()) {
    if (!endMs) return "—";
    const diff = endMs - nowMs;
    if (diff <= 0) return "истёк";
    const total = Math.ceil(diff / 1000);
    const days = Math.floor(total / 86400);
    const hours = Math.floor((total % 86400) / 3600);
    const mins = Math.floor((total % 3600) / 60);
    const secs = total % 60;
    if (days > 0) return `${days} д ${pad2(hours)}:${pad2(mins)}:${pad2(secs)}`;
    return `${pad2(hours)}:${pad2(mins)}:${pad2(secs)}`;
  }

  function waitLabel(ms) {
    const sec = Math.max(0, Math.ceil(ms / 1000));
    if (sec < 60) return `${sec} с`;
    const mins = Math.floor(sec / 60);
    const s = sec % 60;
    if (mins < 60) return s ? `${mins} мин ${s} с` : `${mins} мин`;
    const hours = Math.floor(mins / 60);
    const m = mins % 60;
    return m ? `${hours} ч ${m} мин` : `${hours} ч`;
  }

  /* ---------------- ошибки ---------------- */

  class ApiError extends Error {
    constructor(message, status = 0, auth = false) {
      super(message);
      this.name = "ApiError";
      this.status = status;
      this.auth = auth;
    }
  }

  class RateLimitError extends Error {
    constructor(message, resetAt = 0) {
      super(message);
      this.name = "RateLimitError";
      this.resetAt = resetAt;
    }
  }

  class CancelledError extends Error {
    constructor() {
      super("Отменено");
      this.name = "CancelledError";
    }
  }

  /* ---------------- кэш проверенных предметов ---------------- */

  function freshEntry(raw) {
    const entry = { ok: !!raw.ok, at: Number.isFinite(+raw.at) ? Math.max(0, +raw.at) : 0, q: [] };
    if (Number.isFinite(+raw.lotsTotal)) entry.lotsTotal = Math.max(0, Math.floor(+raw.lotsTotal));
    if (Number.isFinite(+raw.histTotal)) entry.histTotal = Math.max(0, Math.floor(+raw.histTotal));
    if (raw.seed === true && raw.ok) entry.seed = true;
    if (typeof raw.note === "string" && raw.note) entry.note = raw.note.slice(0, 160);
    if (Array.isArray(raw.q)) entry.q = mergeQ(raw.q, []);
    return entry;
  }

  function mergeQ(a, b) {
    const set = new Set();
    for (const list of [a, b]) {
      if (!Array.isArray(list)) continue;
      for (const q of list) if (Number.isInteger(q) && q >= 0 && q <= 5) set.add(q);
    }
    return [...set].sort((x, y) => x - y);
  }

  function loadCache() {
    const base = { v: 1, catalog: CATALOG.version, items: {}, lastItem: "" };
    let saved = null;
    try {
      saved = JSON.parse(localStorage.getItem(STORE_KEY) || "null");
    } catch {
      saved = null;
    }
    if (
      saved &&
      typeof saved === "object" &&
      saved.v === 1 &&
      saved.catalog === CATALOG.version &&
      saved.items &&
      typeof saved.items === "object"
    ) {
      for (const [id, raw] of Object.entries(saved.items)) {
        if (!ITEM_BY_ID.has(id) || !raw || typeof raw !== "object") continue;
        base.items[id] = freshEntry(raw);
      }
    }
    for (const id of SEEDS) {
      if (!ITEM_BY_ID.has(id)) continue;
      const entry = base.items[id] || { ok: false, at: 0, q: [] };
      entry.ok = true;
      entry.seed = true;
      delete entry.note;
      base.items[id] = entry;
    }
    if (typeof saved?.lastItem === "string" && ITEM_BY_ID.has(saved.lastItem)) {
      base.lastItem = saved.lastItem;
    }
    return base;
  }

  function isVerifiedIn(store, id) {
    const entry = store.items[id];
    return !!(entry && entry.ok);
  }

  let cache = loadCache();
  let cacheTimer = null;

  function saveCache() {
    clearTimeout(cacheTimer);
    cacheTimer = null;
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify(cache));
    } catch {
      /* переполнение localStorage не должно ломать вкладку */
    }
  }

  function saveCacheSoon() {
    if (cacheTimer !== null) return;
    cacheTimer = setTimeout(saveCache, 140);
  }

  function isVerified(id) {
    return isVerifiedIn(cache, id);
  }

  // Торгуемость уже известна: подтверждена или недавно проверена и не торгуется.
  function isResolved(id) {
    const entry = cache.items[id];
    if (!entry) return false;
    if (entry.ok) return true;
    return Date.now() - (entry.at || 0) < NEG_TTL;
  }

  function isFreshNegative(id) {
    const entry = cache.items[id];
    return !!(entry && !entry.ok && isResolved(id));
  }

  function verifiedQ(id) {
    const entry = cache.items[id];
    return entry && entry.ok && Array.isArray(entry.q) ? entry.q : [];
  }

  function mergeEntry(prev, next) {
    const out = { ok: !!next.ok, at: next.at || 0, q: mergeQ(prev?.q, next.q) };
    if (Number.isFinite(next.lotsTotal)) out.lotsTotal = next.lotsTotal;
    else if (Number.isFinite(prev?.lotsTotal)) out.lotsTotal = prev.lotsTotal;
    if (Number.isFinite(next.histTotal)) out.histTotal = next.histTotal;
    else if (Number.isFinite(prev?.histTotal)) out.histTotal = prev.histTotal;
    if (next.note) out.note = next.note;
    if (out.ok && prev?.seed) out.seed = true;
    return out;
  }

  // Добавляет качества (qlt), увиденные в лотах или истории, к кэшу предмета.
  function addQualities(id, qlts) {
    const item = ITEM_BY_ID.get(id);
    if (!item || !isArtifact(item) || !qlts || !qlts.length) return false;
    const entry = cache.items[id] || (cache.items[id] = { ok: false, at: 0, q: [] });
    const merged = mergeQ(entry.q, qlts);
    if (merged.length === (entry.q ? entry.q.length : 0)) return false;
    entry.q = merged;
    return true;
  }

  /* ---------------- нативный мост ---------------- */

  const pending = new Map();
  let reqSeq = 0;

  function bridgePost(message) {
    const webview = window.chrome && window.chrome.webview;
    if (webview && typeof webview.postMessage === "function") {
      webview.postMessage(message);
      return true;
    }
    if (window.ipc && typeof window.ipc.postMessage === "function") {
      window.ipc.postMessage(message);
      return true;
    }
    return false;
  }

  function bridgeAvailable() {
    return !!(
      (window.chrome && window.chrome.webview && typeof window.chrome.webview.postMessage === "function") ||
      (window.ipc && typeof window.ipc.postMessage === "function")
    );
  }

  function nativeCall(command, ...args) {
    return new Promise((resolve, reject) => {
      if (!bridgeAvailable()) {
        reject(new ApiError("Нативный слой приложения недоступен. Запусти Stalzone.exe."));
        return;
      }
      const id = `r${++reqSeq}`;
      const timer = setTimeout(() => {
        if (pending.delete(id)) reject(new ApiError("Приложение не ответило вовремя. Попробуй ещё раз."));
      }, 80000);
      pending.set(id, { resolve, reject, timer });
      const message = [command, id, ...args].map((part) => encodeURIComponent(String(part ?? ""))).join("|");
      try {
        if (!bridgePost(message)) throw new Error("bridge unavailable");
      } catch {
        clearTimeout(timer);
        pending.delete(id);
        reject(new ApiError("Нативный слой приложения недоступен. Запусти Stalzone.exe."));
      }
    });
  }

  window.__nativeReply = function (payload) {
    if (!payload || typeof payload !== "object") return;
    const waiter = pending.get(payload.id);
    if (!waiter) return;
    pending.delete(payload.id);
    clearTimeout(waiter.timer);
    waiter.resolve(payload);
  };

  /* ---------------- лимиты и очередь запросов ---------------- */

  const rate = { limit: 0, remaining: null, reset: 0, lastAt: 0, sentAt: 0, cost: 1 };

  function updateRate(reply) {
    if (!reply || reply.type !== "api") return;
    if (reply.source === "official") rate.cost = 2;
    else if (reply.source === "public") rate.cost = 1;
    if (Number.isFinite(+reply.rlLimit) && +reply.rlLimit > 0) rate.limit = +reply.rlLimit;
    if (Number.isFinite(+reply.rlRemaining) && +reply.rlRemaining >= 0) rate.remaining = +reply.rlRemaining;
    let reset = Number(reply.rlReset);
    if (!Number.isFinite(reset) || reset <= 0) reset = 0;
    else if (reset < 1e12) reset *= 1000;
    if (reset) rate.reset = reset;
    rate.lastAt = Date.now();
    renderRate();
  }

  function renderRate() {
    const el = elById("auc-rate-state");
    if (!el) return;
    if (!rate.limit && rate.remaining == null) {
      el.hidden = true;
      return;
    }
    const remaining = rate.remaining == null ? "—" : fmt(rate.remaining);
    const limit = rate.limit ? ` / ${fmt(rate.limit)}` : "";
    const resetTxt = rate.reset ? ` · сброс ${clock(rate.reset)}` : "";
    el.hidden = false;
    el.innerHTML = `<b>${esc(remaining)}</b>${esc(limit)}${esc(resetTxt)}`;
    el.title = `Остаток лимита источника (lunar-zone.ru) из заголовков X-RateLimit-Remaining / X-RateLimit-Limit; сброс — по X-RateLimit-Reset.`;
  }

  // Сколько ждать до следующего запуска запроса, чтобы растянуть остаток лимита до сброса.
  function pacingWait() {
    const t = Date.now();
    let wait = Math.max(0, (rate.sentAt || rate.lastAt) + MIN_GAP - t);
    if (rate.remaining != null) {
      const left = rate.reset ? rate.reset - t : 0;
      const requestsLeft = Math.floor(rate.remaining / Math.max(1, rate.cost));
      if (left > 0) {
        if (requestsLeft <= 0) wait = Math.max(wait, left + 300);
        else wait = Math.max(wait, Math.min(8000, (left / requestsLeft) * 1.12));
      }
    }
    return wait;
  }

  function rateWaitMs() {
    const left = rate.reset ? rate.reset - Date.now() + 250 : 0;
    return left > 0 ? left : 5000;
  }

  function statusMessage(status) {
    switch (status) {
      case 400:
        return "Источник отклонил параметры запроса (HTTP 400)";
      case 401:
        return "Публичный источник отклонил запрос (HTTP 401). Попробуй ещё раз позже.";
      case 403:
        return "Публичный источник отклонил запрос (HTTP 403). Попробуй ещё раз позже.";
      case 404:
        return "Предмет не найден (HTTP 404)";
      case 408:
        return "Источник не ответил вовремя (HTTP 408)";
      case 425:
      case 429:
        return "Превышен лимит запросов источника (HTTP 429)";
      case 500:
      case 502:
      case 503:
      case 504:
      case 520:
      case 521:
      case 522:
      case 523:
      case 524:
        return `Источник временно недоступен (HTTP ${status})`;
      default:
        return status ? `Источник ответил ошибкой (HTTP ${status})` : "";
    }
  }

  function describeReply(reply) {
    const status = Number(reply?.status) || 0;
    const detail = String(reply?.error || "").trim();
    const hint = statusMessage(status);
    // Для обычных HTTP-ошибок показываем понятную подсказку; если пришла
    // техническая деталь (таймаут, обрыв, неожиданный ответ) — показываем её.
    const message =
      detail && (status === 0 || (status >= 200 && status < 300))
        ? detail
        : hint && detail
          ? `${hint} (${detail})`
          : hint || detail || "Не удалось выполнить запрос к источнику";
    return new ApiError(message, status, false);
  }

  // Публичный источник обрабатывает лоты и историю параллельно (2 запроса одновременно).
  const queue = [];
  let queueRunning = 0;
  const queueLimit = () => 2;
  let launchTail = Promise.resolve();

  function pumpQueue() {
    while (queueRunning < queueLimit() && queue.length) {
      const job = queue.shift();
      queueRunning++;
      Promise.resolve()
        .then(job.task)
        .then(job.resolve, job.reject)
        .finally(() => {
          queueRunning = Math.max(0, queueRunning - 1);
          pumpQueue();
        });
    }
  }

  function serial(task) {
    return new Promise((resolve, reject) => {
      queue.push({ task, resolve, reject });
      pumpQueue();
    });
  }

  // Запуск запросов разнесён по времени (MIN_GAP / остаток лимита), но само
  // ожидание ответа идёт параллельно.
  function launchGate(task) {
    const run = launchTail.then(task, task);
    launchTail = run.then(
      () => {},
      () => {}
    );
    return run;
  }

  async function cancellableWait(ms, opts) {
    const end = Date.now() + Math.max(0, ms);
    if (opts && typeof opts.cancelled === "function" && opts.cancelled()) throw new CancelledError();
    let left = end - Date.now();
    while (left > 0) {
      await sleep(Math.min(150, left));
      if (opts && typeof opts.cancelled === "function" && opts.cancelled()) throw new CancelledError();
      left = end - Date.now();
    }
  }

  function notifyWait(opts, ms) {
    if (opts && typeof opts.onWait === "function") opts.onWait(ms);
  }

  function isTransientStatus(status) {
    return (
      status === 0 ||
      status === 408 ||
      status === 425 ||
      status === 500 ||
      status === 502 ||
      status === 503 ||
      status === 504 ||
      (status >= 520 && status <= 524)
    );
  }

  /*
   * Запросы к выбранному источнику: пауза по лимиту, ограничение параллельности,
   * повтор при 429 (ждём сброс лимита) и один автоматический повтор при сетевом
   * сбое/таймауте (WinHTTP 0x80072EE2 приходит как status 0).
   * kind: "lots" | "history"; limit: 1..200; offset: >= 0.
   */
  function apiGet(kind, itemId, limit, offset, opts = {}) {
    const maxWait = Number.isFinite(opts.maxWait) ? opts.maxWait : 12000;
    const maxNetRetries = Number.isFinite(opts.retries) ? opts.retries : 1;
    const cancelled = () => !!(opts && typeof opts.cancelled === "function" && opts.cancelled());
    return serial(async () => {
      let netRetries = 0;
      let limitRetries = 0;
      for (;;) {
        await launchGate(async () => {
          const wait = pacingWait();
          if (wait > maxWait) {
            throw new RateLimitError(
              `Лимит источника почти исчерпан. Следующий запрос — через ${waitLabel(wait)} (сброс в ${rate.reset ? clock(rate.reset) : "—"}).`,
              rate.reset
            );
          }
          if (wait > 2500) notifyWait(opts, wait);
          await cancellableWait(wait, opts);
          notifyWait(opts, 0);
          if (cancelled()) throw new CancelledError();
          rate.sentAt = Date.now();
        });

        const reply = await nativeCall(kind, itemId, String(limit), String(offset), "public");
        updateRate(reply);

        if (reply && reply.type === "api" && reply.ok) {
          let data;
          try {
            data = JSON.parse(String(reply.body || ""));
          } catch {
            throw new ApiError("Источник вернул некорректный ответ (не JSON)", Number(reply.status) || 0);
          }
          if (!data || typeof data !== "object") throw new ApiError("Источник вернул пустой ответ", Number(reply.status) || 0);
          return data;
        }

        const err = describeReply(reply);
        if (err.status === 429) {
          const wait429 = rateWaitMs();
          if (limitRetries < 2 && wait429 <= 70000) {
            limitRetries++;
            notifyWait(opts, wait429);
            await cancellableWait(wait429, opts);
            notifyWait(opts, 0);
            continue;
          }
          throw new RateLimitError(
            `Превышен лимит запросов источника (HTTP 429). Сброс лимита в ${rate.reset ? clock(rate.reset) : "—"} (через ${waitLabel(wait429)}).`,
            rate.reset
          );
        }
        if (isTransientStatus(err.status) && netRetries < maxNetRetries && !cancelled()) {
          netRetries++;
          await cancellableWait(1400 + netRetries * 800, opts);
          continue;
        }
        throw err;
      }
    });
  }

  const filters = { q: "", group: "all", rarity: "all" };
  let viewLimit = CATALOG_PAGE;
  let uiBuilt = false;
  let domBound = false;
  let started = false;
  let tickTimer = 0;
  let verifyTimer = 0;

  const detail = {
    id: "",
    item: null,
    token: 0,
    lots: [],
    lotsRaw: 0,
    lotsLive: 0,
    lotsTotal: 0,
    lotsHasMore: false,
    lotsBusy: false,
    lotsRefreshing: false,
    lotsDone: false,
    lotsError: "",
    lotsUpdatedAt: 0,
    expiredHidden: 0,
    prices: [],
    pricesRaw: 0,
    histTotal: 0,
    histHasMore: false,
    histBusy: false,
    histRefreshing: false,
    histDone: false,
    histError: "",
    histUpdatedAt: 0,
    refreshInFlight: false,
    refreshError: "",
    nextRefreshAt: 0,
    chartPoints: []
  };

  const auto = { queue: [], active: false, error: "" };
  const inflight = new Map();

  const scan = {
    running: false,
    cancel: false,
    token: 0,
    done: 0,
    total: 0,
    found: 0,
    errors: 0,
    current: "",
    waiting: 0,
    startedAt: 0,
    finishedAt: 0,
    stopped: ""
  };

  /* ---------------- доступ к API ---------------- */

  function setApiState(text, title = "") {
    const el = elById("auc-api-state");
    if (!el) return;
    el.innerHTML = `<b>API</b> ${esc(text)}`;
    el.title = title || "";
  }
  /* ---------------- рабочая область и пустое состояние ---------------- */

  function icon(name) {
    if (name === "chart") {
      return `<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 19V5"/><path d="M4 19h16"/><path d="m7 15 3.5-4 3 2.5L18 8"/><circle cx="18" cy="8" r="1.2" fill="currentColor" stroke="none"/></svg>`;
    }
    return "";
  }

  function emptyMarkup() {
    const ids = SEEDS.filter((id) => ITEM_BY_ID.has(id));
    const fallback = ids.length ? ids : ITEMS.slice(0, 5).map((item) => item.id);
    const buttons = fallback
      .map((id) => {
        const item = ITEM_BY_ID.get(id);
        return `<button type="button" data-auc="open" data-id="${esc(id)}">${esc(item.name)}</button>`;
      })
      .join("");
    return `<div class="auc-empty-icon">${icon("chart")}</div>
      <h3>${fallback.length ? "Выбери предмет — покажу лоты и продажи" : "Найди предмет"}</h3>
      <p>Выбери предмет в каталоге слева или найди его по названию — активные лоты, цены за штуку и история продаж загрузятся сразу.</p>
      ${buttons ? `<div class="auc-quick">${buttons}</div>` : ""}
      <p class="auc-empty-keys">Публичные данные аукциона RU · автообновление открытого предмета каждые 15 секунд.</p>`;
  }

  function clearDetail() {
    detail.id = "";
    detail.item = null;
    detail.token++;
    resetDetailData();
  }

  function resetDetailData() {
    detail.lots = [];
    detail.lotsRaw = 0;
    detail.lotsLive = 0;
    detail.lotsTotal = 0;
    detail.lotsHasMore = false;
    detail.lotsBusy = false;
    detail.lotsRefreshing = false;
    detail.lotsDone = false;
    detail.lotsError = "";
    detail.lotsUpdatedAt = 0;
    detail.expiredHidden = 0;
    detail.prices = [];
    detail.pricesRaw = 0;
    detail.histTotal = 0;
    detail.histHasMore = false;
    detail.histBusy = false;
    detail.histRefreshing = false;
    detail.histDone = false;
    detail.histError = "";
    detail.histUpdatedAt = 0;
    detail.refreshInFlight = false;
    detail.refreshError = "";
    detail.nextRefreshAt = 0;
    detail.chartPoints = [];
  }

  function pickInitialItem() {
    if (cache.lastItem && ITEM_BY_ID.has(cache.lastItem)) return cache.lastItem;
    const seed = SEEDS.find((id) => ITEM_BY_ID.has(id));
    if (seed) return seed;
    const any = ITEMS[0];
    return any ? any.id : "";
  }

  function ensureWorkspace() {
    buildStaticUi();
    const scanBox = elById("auc-scan");
    if (scanBox) scanBox.hidden = true;
    renderCatalog();
    if (!detail.id) {
      const pick = pickInitialItem();
      if (pick) openItem(pick);
    } else if (!detail.item) {
      detail.item = ITEM_BY_ID.get(detail.id) || null;
    }
  }

  function renderWorkspace() {
    const workspace = elById("auc-workspace");
    if (!workspace) return;
    workspace.hidden = false;
    const scanBox = elById("auc-scan");
    if (scanBox) scanBox.hidden = true;
    setApiState("публичный API", "Источник — открытый веб-API lunar-zone.ru (регион RU). Ключи не нужны; открытый предмет обновляется каждые 15 с.");
    ensureWorkspace();
    renderDetail();
    tick();
  }

  /* ---------------- каталог и поиск ---------------- */

  function groupCounts() {
    const counts = new Array(GROUPS.length).fill(0);
    for (const item of ITEMS) counts[item.group] = (counts[item.group] || 0) + 1;
    return counts;
  }

  function buildStaticUi() {
    if (uiBuilt) return;
    uiBuilt = true;

    const groupSel = elById("auc-filter-group");
    if (groupSel) {
      groupSel.innerHTML =
        `<option value="all">Все категории</option>` +
        GROUPS.map((entry, index) => `<option value="${index}">${esc(entry[1])}</option>`).join("");
    }

    const raritySel = elById("auc-filter-rarity");
    if (raritySel) {
      raritySel.innerHTML =
        `<option value="all">Любая редкость</option>` +
        `<optgroup label="Артефакты · качество (qlt)">` +
        QUALITY.map((q, index) => `<option value="q${index}">${esc(q.name)}</option>`).join("") +
        `</optgroup>` +
        `<optgroup label="Остальные · ранг в базе">` +
        RANK_LABELS.map((label, index) => `<option value="r${index}">${esc(label)}</option>`).join("") +
        `</optgroup>`;
    }

    const scopeSel = elById("auc-scan-scope");
    if (scopeSel) {
      const counts = groupCounts();
      scopeSel.innerHTML =
        `<option value="all">Все предметы · ${fmt(ITEMS.length)}</option>` +
        GROUPS.map((entry, index) => (counts[index] ? `<option value="${index}">${esc(entry[1])} · ${fmt(counts[index])}</option>` : "")).join("");
    }

    renderScan();
  }

  function updateGroupOptionCounts(verifiedAll) {
    const sel = elById("auc-filter-group");
    if (!sel) return;
    const counts = new Array(GROUPS.length).fill(0);
    for (const item of verifiedAll) counts[item.group] = (counts[item.group] || 0) + 1;
    for (let i = 0; i < GROUPS.length; i++) {
      const opt = sel.options[i + 1];
      if (opt) opt.textContent = `${GROUPS[i][1]} (${fmt(counts[i] || 0)})`;
    }
  }

  function matchGroup(item) {
    return filters.group === "all" || item.group === Number(filters.group);
  }

  function matchRarity(item) {
    const value = filters.rarity;
    if (value === "all") return true;
    if (value[0] === "q") {
      if (!isArtifact(item)) return false;
      const tier = Number(value.slice(1));
      return verifiedQ(item.id).includes(tier);
    }
    if (value[0] === "r") return !isArtifact(item) && item.rank === Number(value.slice(1));
    return true;
  }

  function catalogMatches(query) {
    const q = norm(query);
    if (!q) return null;
    const tokens = q.split(/\s+/).filter(Boolean);
    const out = [];
    for (const item of ITEMS) {
      const name = norm(item.name);
      const id = item.id.toLowerCase();
      let score = 0;
      if (id === q) score = 100;
      else if (name === q) score = 95;
      else if (name.startsWith(q)) score = 80 - Math.min(20, name.length - q.length) / 4;
      else if (tokens.every((token) => name.includes(token) || id.includes(token))) {
        const idx = tokens.length === 1 ? name.indexOf(tokens[0]) : 0;
        score = 60 - Math.min(30, Math.max(0, idx) / 2);
        if (tokens.length === 1 && id.startsWith(tokens[0])) score += 10;
      } else if (tokens.some((token) => token.length >= 2 && (name.includes(token) || id.startsWith(token)))) score = 25;
      else continue;
      out.push({ item, score });
    }
    out.sort(
      (a, b) =>
        b.score - a.score ||
        Number(isVerified(b.item.id)) - Number(isVerified(a.item.id)) ||
        a.item.name.length - b.item.name.length ||
        a.item.name.localeCompare(b.item.name, "ru")
    );
    return out.map((entry) => entry.item);
  }

  function checkedCount() {
    let checked = 0;
    for (const item of ITEMS) {
      const entry = cache.items[item.id];
      if (entry && (entry.ok || (entry.at || 0) > 0)) checked++;
    }
    return checked;
  }

  function catalogRow(item) {
    const [c1, c2] = groupColors(item);
    let meta = "";
    if (isArtifact(item)) {
      const qs = verifiedQ(item.id);
      meta = qs.length
        ? qs.map((tier) => `<i class="auc-qdot" style="--qc:${QUALITY[tier].color}" title="${esc(QUALITY[tier].name)}"></i>`).join("")
        : `<i class="auc-qdot" style="--qc:${GOLD}" title="Качество уточнится при открытии предмета"></i>`;
    } else {
      meta = `<span class="auc-rank-tag">${esc(rankLabel(item.rank))}</span>`;
    }
    const active = detail.id === item.id;
    return `<button type="button" class="auc-row${active ? " active" : ""}" role="listitem" data-auc="open" data-id="${esc(item.id)}" aria-pressed="${active}">
      <span class="auc-row-avatar" style="--c1:${c1};--c2:${c2}">${esc(initialOf(item.name))}</span>
      <span class="auc-row-text"><b>${esc(item.name)}</b><small>${esc(item.catLabel)} · ${esc(item.id)}</small></span>
      <span class="auc-row-meta">${meta}</span>
    </button>`;
  }

  function renderSearchHint(matches, verifiedAll) {
    const hint = elById("auc-search-hint");
    if (!hint) return;
    if (isPublicSource()) {
      if (!filters.q) {
        hint.textContent = `В каталоге ${fmt(ITEMS.length)} предметов. Открой любой — лоты, цены за штуку и история продаж загрузятся без ключей.`;
      } else {
        hint.textContent = `В справочнике найдено ${fmt((matches || []).length)}. Нажми Enter или выбери предмет в каталоге слева.`;
      }
      return;
    }
    if (!filters.q) {
      hint.textContent = `В каталоге — только предметы, которые реально торгуются. Проверено ${fmt(checkedCount())} из ${fmt(ITEMS.length)}, торгуется ${fmt(verifiedAll.length)}.`;
      return;
    }
    const verifiedMatches = (matches || []).filter((item) => isVerified(item.id)).length;
    hint.textContent = `В справочнике найдено ${fmt((matches || []).length)}, торгуется среди них ${fmt(verifiedMatches)}. Непроверенные совпадения проверяются через API.`;
  }

  function topAutoCandidates() {
    if (!filters.q || norm(filters.q).length < 2) return [];
    const matches = catalogMatches(filters.q) || [];
    const out = [];
    for (const item of matches) {
      if (inflight.has(item.id) || isResolved(item.id)) continue;
      out.push(item.id);
      if (out.length >= AUTO_VERIFY_LIMIT) break;
    }
    return out;
  }

  function renderSearchCandidates(matchesArg, verifiedArg) {
    const box = elById("auc-candidates");
    if (!box) return;
    if (isPublicSource() || !filters.q || norm(filters.q).length < 2) {
      box.hidden = true;
      box.innerHTML = "";
      return;
    }
    const matches = matchesArg || catalogMatches(filters.q) || [];
    const verifiedIds = new Set((verifiedArg || ITEMS.filter((item) => isVerified(item.id))).map((item) => item.id));
    const allCands = matches.filter((item) => !verifiedIds.has(item.id));
    const cands = allCands.slice(0, 4);
    const parts = [
      `<div class="auc-cand-head">Проверка по API <span>${cands.length ? `${cands.length} из ${fmt(matches.length)}` : fmt(matches.length)}</span></div>`
    ];
    if (!matches.length) {
      parts.push(`<div class="auc-nothing" style="padding:6px 4px">В справочнике нет предметов с таким названием или ID.</div>`);
    } else if (!cands.length) {
      parts.push(`<div class="auc-nothing" style="padding:6px 4px">Все найденные предметы уже проверены и торгуются — выбери их в каталоге ниже.</div>`);
    } else {
      for (const item of cands) {
        const busy = inflight.has(item.id);
        const negative = isFreshNegative(item.id);
        let status;
        if (busy) status = `<span class="auc-cand-status"><i class="auc-spinner"></i>Проверяю…</span>`;
        else if (negative) status = `<span class="auc-cand-status bad">Не торгуется</span>`;
        else status = `<span class="auc-cand-status">не проверен</span>`;
        const button =
          busy || !negative
            ? ""
            : `<button type="button" class="auc-mini-btn" data-auc="verify" data-id="${esc(item.id)}" data-force="1" title="Проверить заново через API">Повторить</button>`;
        parts.push(`<div class="auc-cand">
          <span class="auc-cand-text"><b>${esc(item.name)}</b><small>${esc(item.groupLabel)} · ${esc(item.catLabel)} · ${esc(item.id)}</small></span>
          ${status}
          ${button}
        </div>`);
      }
      if (matches.length > cands.length) {
        parts.push(`<div class="auc-nothing" style="padding:4px">${allCands.length > cands.length ? `Ещё непроверенных совпадений: ${fmt(allCands.length - cands.length)} — уточни запрос.` : ""}</div>`);
      }
    }
    if (auto.error) parts.push(`<div class="auc-nothing" style="padding:4px;color:#ff9d9d">${esc(auto.error)}</div>`);
    box.innerHTML = parts.join("");
    box.hidden = false;
  }

  function renderCatalog() {
    if (!uiBuilt) return;
    const pub = isPublicSource();
    const query = filters.q;
    const matches = query ? catalogMatches(query) : null;
    const sourceAll = pub ? ITEMS : ITEMS.filter((item) => isVerified(item.id));
    const verifiedAll = ITEMS.filter((item) => isVerified(item.id));
    updateGroupOptionCounts(sourceAll);

    const hasFilter = query !== "" || filters.group !== "all" || filters.rarity !== "all";
    let list = matches ? (pub ? matches.slice() : matches.filter((item) => isVerified(item.id))) : sourceAll.slice();
    list = list.filter((item) => matchGroup(item) && matchRarity(item));

    const shown = list.slice(0, viewLimit);
    const countEl = elById("auc-catalog-count");
    if (countEl) {
      countEl.textContent = hasFilter ? `${fmt(list.length)} из ${fmt(sourceAll.length)}` : fmt(sourceAll.length);
      countEl.title = pub
        ? `Предметы каталога: найдено ${fmt(list.length)}, показано ${fmt(shown.length)} из ${fmt(ITEMS.length)}.`
        : `Торгуемые предметы: найдено ${fmt(list.length)}, показано ${fmt(shown.length)}. Торгуется ${fmt(verifiedAll.length)} из ${fmt(ITEMS.length)} предметов справочника.`;
    }

    const catalogEl = elById("auc-catalog");
    if (catalogEl) {
      if (!shown.length) {
        catalogEl.innerHTML = `<div class="auc-empty-list">${
          pub
            ? "Ничего не найдено. Измени запрос, категорию или редкость."
            : verifiedAll.length
              ? "Среди торгуемых предметов ничего не найдено. Измени запрос или сбрось фильтры."
              : "Пока нет проверенных торгуемых предметов. Запусти проверку категории в блоке выше или введи название в поиск."
        }</div>`;
      } else {
        let html = "";
        let lastGroup = -1;
        for (const item of shown) {
          if (!query && item.group !== lastGroup) {
            lastGroup = item.group;
            html += `<div class="auc-row-group">${esc(item.groupLabel)}</div>`;
          }
          html += catalogRow(item);
        }
        catalogEl.innerHTML = html;
      }
    }

    const moreBtn = elById("auc-catalog-more");
    if (moreBtn) {
      moreBtn.hidden = list.length <= shown.length;
      moreBtn.textContent = `Показать ещё (${fmt(list.length - shown.length)})`;
    }

    renderSearchHint(matches, verifiedAll);
    renderSearchCandidates(matches, verifiedAll);
  }

  function renderSearchCandidatesSafe() {
    if (uiBuilt) renderSearchCandidates();
  }

  /* ---------------- проверка предметов через API ---------------- */

  function mergeEntryIntoCache(id, prev, entry) {
    cache.items[id] = mergeEntry(prev, entry);
    return cache.items[id];
  }

  async function doVerify(id, opts = {}) {
    const item = ITEM_BY_ID.get(id);
    const waitOpts = { maxWait: opts.scan ? 75000 : 12000, cancelled: opts.cancelled, onWait: opts.onWait };
    const prev = cache.items[id];
    let data;
    try {
      data = await apiGet("lots", id, VERIFY_LOTS, 0, waitOpts);
    } catch (error) {
      if (error instanceof ApiError && (error.status === 400 || error.status === 404)) {
        const entry = mergeEntryIntoCache(id, prev, {
          ok: false,
          at: Date.now(),
          q: [],
          lotsTotal: 0,
          histTotal: 0,
          note: `API отклонил запрос (HTTP ${error.status})`
        });
        saveCacheSoon();
        return entry;
      }
      throw error;
    }

    const lots = Array.isArray(data.lots) ? data.lots : [];
    const lotsTotal = Math.max(0, Math.floor(Number(data.total) || 0));
    const nowMs = Date.now();
    const qlts = [];
    let live = 0;
    for (const raw of lots) {
      if (!raw || typeof raw !== "object") continue;
      const endMs = Date.parse(raw.endTime || "") || 0;
      if (endMs > nowMs) live++;
      if (isArtifact(item)) {
        const rawQ = Number(raw.additional?.qlt);
        qlts.push(Number.isFinite(rawQ) ? roundClamp(Math.trunc(rawQ), 0, 5) : 0);
      }
    }
    let proof = live > 0 || (lots.length > 0 && lots.length < lotsTotal);
    let histTotal = 0;
    let histKnown = false;

    if (!proof) {
      try {
        const hist = await apiGet("history", id, isArtifact(item) ? VERIFY_HISTORY : 1, 0, waitOpts);
        const prices = Array.isArray(hist.prices) ? hist.prices : [];
        histTotal = Math.max(0, Math.floor(Number(hist.total) || 0));
        histKnown = true;
        proof = histTotal > 0 || prices.length > 0;
        if (isArtifact(item)) {
          for (const raw of prices) {
            const rawQ = Number(raw?.additional?.qlt);
            qlts.push(Number.isFinite(rawQ) ? roundClamp(Math.trunc(rawQ), 0, 5) : 0);
          }
        }
      } catch (error) {
        if (error instanceof ApiError && (error.status === 400 || error.status === 404)) {
          histKnown = true;
          histTotal = 0;
          proof = false;
        } else {
          throw error;
        }
      }
    }

    const entry = mergeEntryIntoCache(id, prev, {
      ok: proof,
      at: Date.now(),
      q: qlts,
      lotsTotal,
      histTotal: histKnown ? histTotal : prev && Number.isFinite(prev.histTotal) ? prev.histTotal : 0
    });
    saveCacheSoon();
    return entry;
  }

  function verifyItem(id, opts = {}) {
    if (!ITEM_BY_ID.has(id)) return Promise.reject(new ApiError("Предмет отсутствует в справочнике"));
    if (inflight.has(id)) return inflight.get(id);
    const task = doVerify(id, opts).finally(() => {
      inflight.delete(id);
      if (uiBuilt) {
        renderCatalog();
        const box = elById("auc-candidates");
        if (box && !box.hidden) renderSearchCandidates();
      }
    });
    inflight.set(id, task);
    if (uiBuilt) {
      // Сразу показываем «Проверяю…» в блоке кандидатов, не дожидаясь ответа API.
      const box = elById("auc-candidates");
      if (box && !box.hidden) renderSearchCandidates();
    }
    return task;
  }

  async function manualVerify(id) {
    if (isPublicSource() || !ITEM_BY_ID.has(id) || inflight.has(id)) return;
    const item = ITEM_BY_ID.get(id);
    try {
      const entry = await verifyItem(id, { auto: false });
      renderCatalog();
      toast(entry && entry.ok ? `«${item.name}» торгуется на аукционе` : `«${item.name}» не торгуется на аукционе`);
    } catch (error) {
      toast(error?.message || "Не удалось проверить предмет");
      renderCatalog();
    }
  }

  async function pumpAuto() {
    if (isPublicSource() || auto.active) return;
    auto.active = true;
    try {
      while (auto.queue.length) {
        const id = auto.queue.shift();
        if (inflight.has(id) || isResolved(id)) continue;
        try {
          await verifyItem(id, { auto: true });
        } catch (error) {
          if (error instanceof RateLimitError) {
            auto.error = error.message;
            auto.queue = [];
            break;
          }
          /* разовая сетевая ошибка: просто пропускаем кандидата */
        }
        renderCatalog();
      }
    } finally {
      auto.active = false;
      renderSearchCandidatesSafe();
    }
  }

  function scheduleSearchVerify() {
    clearTimeout(verifyTimer);
    if (isPublicSource()) return;
    verifyTimer = setTimeout(() => {
      if (typeof state !== "undefined" && state.activeTab !== "auction") return;
      auto.queue = topAutoCandidates();
      pumpAuto();
    }, 380);
  }

  function searchEnter() {
    if (!filters.q) return;
    const matches = catalogMatches(filters.q) || [];
    if (isPublicSource()) {
      if (!matches.length) {
        toast("В справочнике нет такого предмета");
        return;
      }
      const visible = matches.find((item) => matchGroup(item) && matchRarity(item)) || matches[0];
      openItem(visible.id);
      return;
    }
    const verified = matches.filter((item) => isVerified(item.id));
    if (verified.length) {
      openItem(verified[0].id);
      return;
    }
    if (!matches.length) {
      toast("В справочнике нет такого предмета");
      return;
    }
    const unknown = matches.find((item) => !inflight.has(item.id) && !isFreshNegative(item.id));
    if (unknown) {
      manualVerify(unknown.id);
      return;
    }
    const first = matches.find((item) => !inflight.has(item.id));
    if (first) manualVerify(first.id);
    else toast("Проверка уже идёт…");
  }

  /* ---------------- массовая проверка категории ---------------- */

  function scopeItems(scopeKey) {
    if (scopeKey === "all") return ITEMS.slice();
    const group = Number(scopeKey);
    return ITEMS.filter((item) => item.group === group);
  }

  function renderScan() {
    const progress = elById("auc-scan-progress");
    if (!progress) return;
    const startBtn = elById("auc-scan-start");
    const stopBtn = elById("auc-scan-stop");
    const force = elById("auc-scan-force");
    if (startBtn) {
      startBtn.disabled = scan.running;
      startBtn.textContent = scan.running ? "Проверяю…" : "Проверить";
    }
    if (force) force.disabled = scan.running;

    if (!scan.running && !scan.finishedAt) {
      progress.hidden = true;
      if (stopBtn) stopBtn.hidden = true;
      return;
    }
    progress.hidden = false;
    const stopped = !!scan.stopped && !scan.running;
    const percent = scan.total ? Math.min(100, Math.round((scan.done / scan.total) * 100)) : 0;
    progress.classList.toggle("is-done", !scan.running && !stopped);
    progress.classList.toggle("is-stopped", stopped);

    const textEl = elById("auc-scan-text");
    const pctEl = elById("auc-scan-percent");
    const barEl = elById("auc-scan-bar");
    const etaEl = elById("auc-scan-eta");
    if (pctEl) pctEl.textContent = `${percent}%`;
    if (barEl) barEl.style.width = `${percent}%`;

    if (scan.running) {
      if (textEl) {
        textEl.textContent =
          scan.waiting > 0 ? `Жду лимит API · ${waitLabel(scan.waiting)}` : `Проверяю: ${scan.current || "…"}`;
      }
      if (etaEl) {
        let eta;
        if (scan.done >= 3 && scan.done < scan.total) {
          const elapsed = Date.now() - scan.startedAt;
          eta = `осталось ~ ${waitLabel((elapsed / scan.done) * (scan.total - scan.done))}`;
        } else {
          eta = `проверено ${fmt(scan.done)} из ${fmt(scan.total)}`;
        }
        etaEl.textContent = `${eta} · торгуется ${fmt(scan.found)}`;
      }
    } else {
      if (textEl) {
        textEl.textContent = scan.stopped
          ? `${scan.stopped} · проверено ${fmt(scan.done)} из ${fmt(scan.total)}, торгуется ${fmt(scan.found)}`
          : `Готово: проверено ${fmt(scan.done)} из ${fmt(scan.total)}, торгуется ${fmt(scan.found)}${scan.errors ? `, ошибок ${fmt(scan.errors)}` : ""}`;
      }
      if (etaEl) etaEl.textContent = scan.finishedAt ? `за ${waitLabel(Math.max(0, scan.finishedAt - scan.startedAt))}` : "";
    }

    if (stopBtn) {
      stopBtn.hidden = !scan.running;
      stopBtn.disabled = scan.cancel;
      stopBtn.textContent = scan.cancel ? "Останавливаю…" : "Остановить";
    }
  }

  function cancelScan() {
    if (!scan.running) return;
    scan.cancel = true;
    renderScan();
  }

  async function startScan() {
    if (scan.running || isPublicSource()) return;
    const scopeSel = elById("auc-scan-scope");
    const forceEl = elById("auc-scan-force");
    const scopeKey = scopeSel ? scopeSel.value : "all";
    const force = !!(forceEl && forceEl.checked);
    const candidates = scopeItems(scopeKey).filter((item) => force || !isResolved(item.id));
    if (!candidates.length) {
      toast(
        force
          ? "В выбранной категории нет предметов"
          : "Всё уже проверено — включи «проверить заново», чтобы пройтись по категории ещё раз"
      );
      return;
    }

    const token = ++scan.token;
    scan.running = true;
    scan.cancel = false;
    scan.done = 0;
    scan.total = candidates.length;
    scan.found = 0;
    scan.errors = 0;
    scan.current = "";
    scan.waiting = 0;
    scan.startedAt = Date.now();
    scan.finishedAt = 0;
    scan.stopped = "";
    auto.queue = [];
    auto.error = "";
    renderScan();

    let consecutive = 0;
    for (const item of candidates) {
      if (scan.cancel || token !== scan.token) break;
      scan.current = item.name;
      renderScan();
      try {
        const entry = await verifyItem(item.id, {
          scan: true,
          cancelled: () => scan.cancel || token !== scan.token,
          onWait: (ms) => {
            if (token !== scan.token) return;
            scan.waiting = ms;
            renderScan();
          }
        });
        if (token !== scan.token) return;
        scan.waiting = 0;
        scan.done++;
        if (entry && entry.ok) scan.found++;
        consecutive = 0;
        if (scan.done === 1 || scan.done % 3 === 0 || entry?.ok) renderCatalog();
      } catch (error) {
        scan.waiting = 0;
        if (error instanceof CancelledError || token !== scan.token) break;
        if (error instanceof RateLimitError) {
          scan.stopped = error.message;
          break;
        }
        scan.errors++;
        consecutive++;
        if (consecutive >= 3) {
          scan.stopped = `Запросы не проходят: ${error?.message || "неизвестная ошибка"}`;
          break;
        }
        try {
          await sleep(Math.min(3000, 600 * consecutive));
        } catch {
          /* ignore */
        }
      }
    }

    if (token !== scan.token) return;
    scan.running = false;
    scan.finishedAt = Date.now();
    scan.current = "";
    scan.waiting = 0;
    if (scan.cancel && !scan.stopped) scan.stopped = "Остановлено";
    saveCache();
    renderScan();
    renderCatalog();
    const summary = scan.stopped
      ? `${scan.stopped.replace(/[.\s]+$/, "")} — проверено ${fmt(scan.done)} из ${fmt(scan.total)}, торгуется ${fmt(scan.found)}`
      : `Проверено ${fmt(scan.done)}, торгуется ${fmt(scan.found)}`;
    toast(summary);
  }

  /* ---------------- загрузка лотов и истории предмета ---------------- */

  function mapLot(raw) {
    const amount = Math.max(1, Math.floor(Number(raw.amount) || 0));
    const startPrice = Math.max(0, Number(raw.startPrice) || 0);
    const buyoutPrice = Math.max(0, Number(raw.buyoutPrice) || 0);
    const currentPrice = Math.max(0, Number(raw.currentPrice) || 0);
    const startMs = Date.parse(raw.startTime || "") || 0;
    const endMs = Date.parse(raw.endTime || "") || 0;
    const rawQ = Number(raw.additional?.qlt);
    const qlt = Number.isFinite(rawQ) ? roundClamp(Math.trunc(rawQ), 0, 5) : 0;
    const total = buyoutPrice > 0 ? buyoutPrice : currentPrice > 0 ? currentPrice : startPrice;
    return {
      raw,
      amount,
      startPrice,
      buyoutPrice,
      currentPrice,
      startMs,
      endMs,
      qlt,
      total,
      unit: total / amount,
      key: [raw.startTime, raw.endTime, amount, startPrice, buyoutPrice].join("|")
    };
  }

  function mapPrice(raw) {
    const amount = Math.max(1, Math.floor(Number(raw.amount) || 0));
    const total = Math.max(0, Number(raw.price) || 0);
    const timeMs = Date.parse(raw.time || "") || 0;
    const rawQ = Number(raw.additional?.qlt);
    const qlt = Number.isFinite(rawQ) ? roundClamp(Math.trunc(rawQ), 0, 5) : 0;
    return {
      amount,
      total,
      unit: total / amount,
      timeMs,
      qlt,
      key: [String(raw.time || ""), amount, total, qlt].join("|")
    };
  }

  function openItem(id) {
    const item = ITEM_BY_ID.get(id);
    if (!item || (!isPublicSource() && !isVerified(id))) return;
    if (
      detail.id === id &&
      (detail.lotsBusy || detail.histBusy || detail.lotsDone || detail.histDone || detail.refreshInFlight)
    ) {
      return;
    }
    detail.id = id;
    detail.item = item;
    detail.token++;
    resetDetailData();
    cache.lastItem = id;
    saveCacheSoon();
    renderCatalog();
    renderDetail();
    loadLots();
    loadHistory();
  }

  function reloadDetail() {
    if (!detail.id || !detail.item) return;
    if (detail.refreshInFlight || detail.lotsBusy || detail.histBusy) return;
    refreshDetail(false);
  }

  function collectLots(rawLots, item, seen, nowMs) {
    const live = [];
    const qlts = [];
    let expired = 0;
    for (const raw of rawLots) {
      if (!raw || typeof raw !== "object") continue;
      const lot = mapLot(raw);
      if (!lot.key || seen.has(lot.key)) continue;
      seen.add(lot.key);
      if (isArtifact(item)) qlts.push(lot.qlt);
      if (lot.endMs > nowMs) live.push(lot);
      else expired++;
    }
    return { live, expired, qlts };
  }

  // Первая страница лотов (offset 0, при открытии предмета).
  function appendLotsPage(data, offset) {
    const item = detail.item;
    const rawLots = Array.isArray(data.lots) ? data.lots : [];
    const total = Math.max(0, Math.floor(Number(data.total) || 0));
    const seen = new Set(detail.lots.map((lot) => lot.key));
    const { live, expired, qlts } = collectLots(rawLots, item, seen, Date.now());
    detail.lotsTotal = total;
    detail.lotsRaw = offset + rawLots.length;
    for (const lot of live) detail.lots.push(lot);
    detail.lotsLive = detail.lots.length;
    detail.expiredHidden += expired;
    detail.lotsHasMore = rawLots.length > 0 && detail.lotsRaw < total;
    if (qlts.length) addQualities(detail.id, qlts);
    detail.lotsDone = true;
    detail.lotsError = "";
    detail.lotsUpdatedAt = Date.now();
  }

  // Автообновление: заменяем свежую первую страницу, сохраняя догруженные страницы.
  function replaceLotsPage(data) {
    const item = detail.item;
    const rawLots = Array.isArray(data.lots) ? data.lots : [];
    const total = Math.max(0, Math.floor(Number(data.total) || 0));
    const nowMs = Date.now();
    const seen = new Set();
    const { live: fresh, expired, qlts } = collectLots(rawLots, item, seen, nowMs);
    detail.lotsTotal = total;
    const complete = total <= PAGE || rawLots.length >= total;
    if (complete) {
      detail.lots = fresh;
      detail.lotsRaw = rawLots.length;
      detail.expiredHidden = expired;
      detail.lotsHasMore = false;
    } else {
      const extra = [];
      const extraSeen = new Set(seen);
      for (const lot of detail.lots) {
        if (lot.endMs > nowMs && !extraSeen.has(lot.key)) {
          extraSeen.add(lot.key);
          extra.push(lot);
        }
      }
      detail.lots = fresh.concat(extra);
      detail.lotsRaw = Math.max(detail.lotsRaw, rawLots.length + extra.length);
      detail.expiredHidden += expired;
      detail.lotsHasMore = detail.lotsRaw < total;
    }
    detail.lotsLive = detail.lots.length;
    if (qlts.length) addQualities(detail.id, qlts);
    detail.lotsDone = true;
    detail.lotsError = "";
    detail.lotsUpdatedAt = Date.now();
  }

  // Первая/следующая страница истории (добавляем к уже загруженным продажам).
  function appendPricesPage(data, offset) {
    const item = detail.item;
    const rawPrices = Array.isArray(data.prices) ? data.prices : [];
    const total = Math.max(0, Math.floor(Number(data.total) || 0));
    const seen = new Set(detail.prices.map((price) => price.key));
    const qlts = [];
    for (const raw of rawPrices) {
      if (!raw || typeof raw !== "object") continue;
      const price = mapPrice(raw);
      if (seen.has(price.key)) continue;
      seen.add(price.key);
      if (isArtifact(item)) qlts.push(price.qlt);
      detail.prices.push(price);
    }
    detail.prices.sort((a, b) => b.timeMs - a.timeMs);
    detail.histTotal = total;
    detail.pricesRaw = offset + rawPrices.length;
    detail.histHasMore = rawPrices.length > 0 && detail.pricesRaw < total;
    if (qlts.length) addQualities(detail.id, qlts);
    detail.histDone = true;
    detail.histError = "";
    detail.histUpdatedAt = Date.now();
  }

  // Автообновление истории: свежие 200 продаж + ранее догруженные старые без дублей.
  function replacePricesPage(data) {
    const item = detail.item;
    const rawPrices = Array.isArray(data.prices) ? data.prices : [];
    const total = Math.max(0, Math.floor(Number(data.total) || 0));
    const seen = new Set();
    const fresh = [];
    const qlts = [];
    for (const raw of rawPrices) {
      if (!raw || typeof raw !== "object") continue;
      const price = mapPrice(raw);
      if (seen.has(price.key)) continue;
      seen.add(price.key);
      if (isArtifact(item)) qlts.push(price.qlt);
      fresh.push(price);
    }
    const complete = total <= PAGE || rawPrices.length >= total;
    detail.histTotal = total;
    if (complete) {
      detail.prices = fresh;
      detail.pricesRaw = rawPrices.length;
      detail.histHasMore = false;
    } else {
      const extra = detail.prices.filter((price) => !seen.has(price.key));
      detail.prices = fresh.concat(extra);
      detail.pricesRaw = Math.max(detail.pricesRaw, fresh.length + extra.length);
      detail.histHasMore = detail.pricesRaw < total;
    }
    detail.prices.sort((a, b) => b.timeMs - a.timeMs);
    if (qlts.length) addQualities(detail.id, qlts);
    detail.histDone = true;
    detail.histError = "";
    detail.histUpdatedAt = Date.now();
  }

  async function loadLots() {
    const token = detail.token;
    const id = detail.id;
    const item = detail.item;
    if (!id || !item || detail.lotsBusy || detail.refreshInFlight) return;
    if (detail.lotsDone && !detail.lotsHasMore) return;
    detail.lotsBusy = true;
    detail.lotsError = "";
    renderDetail();
    const offset = detail.lotsRaw;
    let finished = false;
    try {
      const data = await apiGet("lots", id, PAGE, offset, { maxWait: 12000 });
      if (token !== detail.token) return;
      appendLotsPage(data, offset);
      finished = true;
    } catch (error) {
      if (token !== detail.token) return;
      if (error instanceof CancelledError) return;
      detail.lotsError = error?.message || "Не удалось загрузить лоты";
    } finally {
      if (token === detail.token) {
        detail.lotsBusy = false;
        if (finished) noteEvidence();
        saveCacheSoon();
        renderDetail();
        tick();
      }
    }
  }

  async function loadHistory() {
    const token = detail.token;
    const id = detail.id;
    const item = detail.item;
    if (!id || !item || detail.histBusy || detail.refreshInFlight) return;
    if (detail.histDone && !detail.histHasMore) return;
    detail.histBusy = true;
    detail.histError = "";
    renderDetail();
    const offset = detail.pricesRaw;
    let finished = false;
    try {
      const data = await apiGet("history", id, PAGE, offset, { maxWait: 12000 });
      if (token !== detail.token) return;
      appendPricesPage(data, offset);
      finished = true;
    } catch (error) {
      if (token !== detail.token) return;
      if (error instanceof CancelledError) return;
      detail.histError = error?.message || "Не удалось загрузить историю продаж";
    } finally {
      if (token === detail.token) {
        detail.histBusy = false;
        if (finished) noteEvidence();
        saveCacheSoon();
        renderDetail();
        tick();
      }
    }
  }

  // Ненеразрушающее обновление открытого предмета (кнопка «Обновить» и авто каждые 15 с).
  // Старые лоты/история остаются на экране до прихода свежих данных; при сбое — тоже.
  async function refreshDetail(auto = false) {
    const token = detail.token;
    const id = detail.id;
    const item = detail.item;
    if (!id || !item || detail.refreshInFlight) return;
    if (detail.lotsBusy || detail.histBusy) return;
    if (scan.running) {
      if (!auto) toast("Дождись окончания проверки категории");
      return;
    }
    if (auto && (auto.active || inflight.size > 0)) return;
    if (typeof state !== "undefined" && state.activeTab && state.activeTab !== "auction") return;
    const hadLots = detail.lotsDone || detail.lotsRaw > 0 || detail.lots.length > 0;
    const hadHist = detail.histDone || detail.pricesRaw > 0 || detail.prices.length > 0;
    detail.refreshInFlight = true;
    detail.nextRefreshAt = 0;
    if (!auto) {
      detail.refreshError = "";
      renderDetail();
    } else {
      updateRefreshUi();
    }

    let lotsData = null;
    let lotsErr = null;
    let histData = null;
    let histErr = null;
    const lotsReq = apiGet("lots", id, PAGE, 0, { maxWait: 20000 }).then(
      (data) => {
        lotsData = data;
      },
      (error) => {
        lotsErr = error;
      }
    );
    const histReq = apiGet("history", id, PAGE, 0, { maxWait: 20000 }).then(
      (data) => {
        histData = data;
      },
      (error) => {
        histErr = error;
      }
    );
    await Promise.all([lotsReq, histReq]);
    if (token !== detail.token) return;

    let earnedEvidence = false;
    const errors = [];
    if (lotsData) {
      replaceLotsPage(lotsData);
      earnedEvidence = true;
    } else if (lotsErr && !(lotsErr instanceof CancelledError)) {
      const message = lotsErr?.message || "Не удалось обновить лоты";
      if (hadLots) errors.push(`лоты: ${message}`);
      else detail.lotsError = message;
    }
    if (histData) {
      replacePricesPage(histData);
      earnedEvidence = true;
    } else if (histErr && !(histErr instanceof CancelledError)) {
      const message = histErr?.message || "Не удалось обновить историю";
      if (hadHist) errors.push(`история: ${message}`);
      else detail.histError = message;
    }
    if (lotsData) detail.lotsError = "";
    if (histData) detail.histError = "";
    detail.refreshInFlight = false;
    detail.nextRefreshAt = Date.now() + AUTO_REFRESH_MS;
    const lastTs = Math.max(detail.lotsUpdatedAt || 0, detail.histUpdatedAt || 0);
    detail.refreshError = errors.length
      ? `Не удалось обновить ${errors.join("; ")}. Показаны данные от ${clockSec(lastTs || Date.now())}; повторю автоматически через 15 с.`
      : "";
    if (earnedEvidence) {
      noteEvidence();
      saveCacheSoon();
    }
    renderDetail();
    tick();
  }

  // Обновляет кэш по фактам, увиденным в лотах и истории открытого предмета.
  function noteEvidence() {
    const id = detail.id;
    const item = detail.item;
    if (!id || !item) return;
    const proof = detail.lotsLive > 0 || (detail.lotsDone && detail.lotsRaw < detail.lotsTotal) || detail.histTotal > 0;
    const prev = cache.items[id];
    const prevOk = !!(prev && prev.ok);
    let entry = prev;
    if (proof) {
      if (!entry) entry = cache.items[id] = { ok: false, at: 0, q: [] };
      entry.ok = true;
      entry.at = Date.now();
      if (detail.lotsDone || detail.lotsTotal) entry.lotsTotal = detail.lotsTotal;
      if (detail.histDone) entry.histTotal = detail.histTotal;
      delete entry.note;
    } else if (detail.lotsDone && detail.histDone) {
      if (!entry) entry = cache.items[id] = { ok: false, at: 0, q: [] };
      entry.ok = false;
      entry.at = Date.now();
      entry.lotsTotal = detail.lotsTotal;
      entry.histTotal = detail.histTotal;
      delete entry.seed;
    } else {
      return;
    }
    cache.items[id] = entry;
    if (prevOk !== !!entry.ok) renderCatalog();
    saveCacheSoon();
  }

  function refreshStateMarkup(nowMs = Date.now()) {
    const ts = Math.max(detail.lotsUpdatedAt || 0, detail.histUpdatedAt || 0);
    const parts = [];
    if (detail.refreshInFlight) {
      parts.push(`<i class="auc-spinner"></i><span>обновляю…</span>`);
      if (ts) parts.push(`<small>данные от ${clockSec(ts)}</small>`);
      return parts.join("");
    }
    const loading = detail.lotsBusy || detail.histBusy;
    if (loading) parts.push(`<i class="auc-spinner"></i><span>${ts ? "догружаю…" : "загрузка…"}</span>`);
    if (ts) parts.push(`<span>обновлено в ${clockSec(ts)}</span>`);
    if (detail.nextRefreshAt) {
      const left = detail.nextRefreshAt - nowMs;
      parts.push(`<small>${left > 0 ? `автообновление через ${Math.ceil(left / 1000)} с` : "автообновление…"}</small>`);
    }
    return parts.join("");
  }

  function updateRefreshUi(nowMs = Date.now()) {
    const stateEl = elById("auc-refresh-state");
    if (stateEl) {
      const html = refreshStateMarkup(nowMs);
      if (stateEl.dataset.html !== html) {
        stateEl.dataset.html = html;
        stateEl.innerHTML = html;
      }
    }
    const btn = document.querySelector('#auc-detail [data-auc="refresh"]');
    if (btn) {
      const busy = detail.refreshInFlight || detail.lotsBusy || detail.histBusy;
      if (btn.disabled !== busy) btn.disabled = busy;
      const html = busy ? `<span class="auc-spinner"></span> Обновляю…` : "Обновить";
      if (btn.dataset.html !== html) {
        btn.dataset.html = html;
        btn.innerHTML = html;
      }
    }
  }

  function tick() {
    if (typeof state === "undefined" || state.activeTab !== "auction") return;
    if (!isAuctionActive()) return;
    if (!detail.id) return;
    const nowMs = Date.now();
    if (detail.lots.length) {
      const live = detail.lots.filter((lot) => lot.endMs > nowMs);
      const removed = detail.lots.length - live.length;
      if (removed > 0) {
        detail.lots = live;
        detail.lotsLive = live.length;
        detail.expiredHidden += removed;
        renderDetail();
      }
    }
    document.querySelectorAll("#auc-detail [data-left]").forEach((node) => {
      const endMs = Number(node.dataset.left) || 0;
      const diff = endMs - nowMs;
      node.textContent = leftLabel(endMs, nowMs);
      node.classList.toggle("is-soon", diff > 0 && diff < 3600 * 1000);
      node.classList.toggle("is-expired", diff <= 0);
    });
    document.querySelectorAll("#auc-detail [data-ago]").forEach((node) => {
      node.textContent = agoLabel(Number(node.dataset.ago) || 0, nowMs);
    });

    const settled =
      (detail.lotsDone || !!detail.lotsError) && (detail.histDone || !!detail.histError) && !detail.lotsBusy && !detail.histBusy;
    if (!detail.refreshInFlight && !detail.nextRefreshAt && settled) {
      const last = Math.max(detail.lotsUpdatedAt || 0, detail.histUpdatedAt || 0);
      detail.nextRefreshAt = last && nowMs - last >= AUTO_REFRESH_MS ? nowMs : nowMs + AUTO_REFRESH_MS;
    }
    updateRefreshUi(nowMs);
    if (
      detail.nextRefreshAt &&
      nowMs >= detail.nextRefreshAt &&
      !detail.refreshInFlight &&
      !detail.lotsBusy &&
      !detail.histBusy &&
      document.visibilityState !== "hidden" &&
      !scan.running &&
      !auto.active &&
      inflight.size === 0
    ) {
      refreshDetail(true);
    }
  }

  /* ---------------- отрисовка выбранного предмета ---------------- */

  function statTile(label, valueHtml, subHtml, cls = "") {
    return `<div class="auc-stat ${cls}"><span>${esc(label)}</span><b>${valueHtml}</b><small>${subHtml}</small></div>`;
  }

  function qualityChips(item, liveLots, prices) {
    const stats = QUALITY.map(() => ({ lots: 0, minLot: 0, sales: 0, minSale: 0 }));
    for (const lot of liveLots) {
      const s = stats[lot.qlt];
      s.lots++;
      if (!s.minLot || lot.unit < s.minLot) s.minLot = lot.unit;
    }
    for (const price of prices) {
      const s = stats[price.qlt];
      s.sales++;
      if (!s.minSale || price.unit < s.minSale) s.minSale = price.unit;
    }
    const chips = QUALITY.map((quality, tier) => {
      const s = stats[tier];
      const any = s.lots > 0 || s.sales > 0;
      const lines = [];
      if (s.lots > 0) lines.push(`лоты: ${fmt(s.lots)} · от ${unitText(s.minLot)}`);
      if (s.sales > 0) lines.push(`продажи: ${fmt(s.sales)} · от ${unitText(s.minSale)}`);
      const line = any ? lines.join(" · ") : "нет в загруженных данных";
      return `<div class="auc-q-chip${any ? "" : " dim"}" title="${esc(`${quality.name} — ${quality.hint}. ${line}. Счётчики и минимумы — по загруженным лотам и продажам.`)}">
        <span class="auc-q-swatch" style="--qc:${quality.color}">${tier}</span>
        <span class="auc-q-info"><b>${esc(quality.name)}</b><small>${esc(line)}</small></span>
      </div>`;
    }).join("");
    return `<div class="auc-q-chips">${chips}</div>
      <p class="auc-q-note">Качество артефакта берётся из лота и записи о продаже: <code>additional.qlt</code> 0 — Обычный, 1 — Необычный, 2 — Особый, 3 — Редкий, 4 — Исключительный, 5 — Легендарный. Если поле не указано, предмет считается обычным (0).</p>`;
  }

  function statsMarkup(item, liveLots, prices) {
    const tiles = [];

    // Активные лоты
    let lotsValue = "—";
    let lotsSub = "";
    const lotsFirstLoading = !detail.lotsDone && detail.lotsBusy;
    if (lotsFirstLoading) {
      lotsValue = "…";
      lotsSub = "загружаю лоты";
    } else if (detail.lotsError && !detail.lotsDone && !detail.lotsRaw) {
      lotsSub = "лоты не загрузились";
    } else {
      lotsValue = `${fmt(detail.lotsLive)}${detail.lotsHasMore ? "+" : ""}`;
      const subs = [];
      if (detail.lotsRaw < detail.lotsTotal) subs.push(`загружено ${fmt(detail.lotsRaw)} из ${fmt(detail.lotsTotal)}`);
      else subs.push(`в индексе API: ${fmt(detail.lotsTotal)}`);
      if (detail.expiredHidden > 0) subs.push(`скрыто истёкших: ${fmt(detail.expiredHidden)}`);
      lotsSub = subs.join(" · ");
    }
    tiles.push(statTile("Активные лоты", lotsValue, esc(lotsSub), "is-accent"));

    // Мин. цена лота
    if (liveLots.length) {
      let minLot = liveLots[0];
      for (const lot of liveLots) if (lot.unit < minLot.unit) minLot = lot;
      const sub = `${minLot.amount > 1 ? `лот ${money(minLot.total)} · ` : ""}${detail.lotsHasMore ? "минимум по загруженным" : "самый дешёвый лот"}`;
      tiles.push(statTile("Мин. цена лота", `${fmt(round2(minLot.unit))}<em>/шт</em>`, esc(sub)));
    } else {
      const sub = lotsFirstLoading ? "загружаю лоты" : detail.lotsError && !detail.lotsDone ? "лоты не загрузились" : "нет активных лотов";
      tiles.push(statTile("Мин. цена лота", "—", esc(sub)));
    }

    // Последняя продажа
    const histFirstLoading = !detail.histDone && detail.histBusy;
    if (prices.length) {
      const last = prices[0];
      const sub = `<span data-ago="${last.timeMs}">${esc(agoLabel(last.timeMs))}</span> · ${esc(unitText(last.unit))}${last.amount > 1 ? ` · лот ${money(last.total)}` : ""}`;
      tiles.push(statTile("Последняя продажа", esc(fmtDate(last.timeMs, true)), sub, "is-good"));
    } else {
      const sub = histFirstLoading ? "загружаю историю" : detail.histError && !detail.histDone ? "история не загрузилась" : "продаж в истории нет";
      tiles.push(statTile("Последняя продажа", "—", esc(sub)));
    }

    // Продаж всего
    let salesValue = "—";
    let salesSub = "история продаж";
    if (detail.histDone || detail.pricesRaw > 0) {
      salesValue = fmt(detail.histTotal);
      salesSub = detail.histTotal > 0 ? `загружено записей: ${fmt(detail.prices.length)}` : "история продаж пуста";
    } else if (histFirstLoading) {
      salesValue = "…";
      salesSub = "загружаю историю";
    } else if (detail.histError) {
      salesSub = "история не загрузилась";
    }
    tiles.push(statTile("Продаж всего", salesValue, esc(salesSub)));

    // Мин. и средняя продажа
    if (prices.length) {
      let minSale = prices[0];
      let sum = 0;
      for (const price of prices) {
        if (price.unit < minSale.unit) minSale = price;
        sum += price.unit;
      }
      const avg = sum / prices.length;
      tiles.push(statTile("Мин. цена продажи", `${fmt(round2(minSale.unit))}<em>/шт</em>`, detail.histHasMore ? "минимум по загруженным" : "загруженная история"));
      tiles.push(statTile("Средняя продажа", `${fmt(round2(avg))}<em>/шт</em>`, `по ${fmt(prices.length)} загруженным продажам`));
    } else {
      const sub = histFirstLoading ? "загружаю историю" : "нет данных";
      tiles.push(statTile("Мин. цена продажи", "—", sub));
      tiles.push(statTile("Средняя продажа", "—", sub));
    }

    return `<div class="auc-stats">${tiles.join("")}</div>`;
  }

  function errorBox(message, action, btnLabel = "Повторить") {
    return `<div class="auc-error-box"><span>${esc(message)}</span><button type="button" class="auc-retry-btn" data-auc="${action}">${esc(btnLabel)}</button></div>`;
  }

  function sortTh(table, key, label, cls = "", title = "") {
    const cur = sorts[table];
    const active = cur.key === key;
    const dir = active ? cur.dir : SORT_DIR[table][key] || "asc";
    const aria = active ? (cur.dir === "asc" ? "ascending" : "descending") : "none";
    const arrow = active ? (cur.dir === "asc" ? "▲" : "▼") : "↕";
    const thTitle = `${title || label}${active ? ` · сортировка по ${cur.dir === "asc" ? "возрастанию" : "убыванию"}` : " · нажми, чтобы отсортировать"}`;
    return `<th class="${cls}${active ? " is-sorted" : ""}" aria-sort="${aria}" title="${esc(thTitle)}"><button type="button" class="auc-sort${active ? " active" : ""}" data-auc="sort-${table}" data-key="${esc(key)}">${esc(label)}<i class="auc-sort-arrow" aria-hidden="true">${arrow}</i></button></th>`;
  }

  function sortedLots(lots) {
    const cur = sorts.lots;
    const sign = cur.dir === "desc" ? -1 : 1;
    const value = (lot) => {
      switch (cur.key) {
        case "total":
          return lot.total;
        case "amount":
          return lot.amount;
        case "qlt":
          return lot.qlt;
        case "bid":
          return lot.currentPrice > 0 ? lot.currentPrice : lot.startPrice;
        case "start":
          return lot.startMs;
        case "end":
          return lot.endMs;
        case "unit":
        default:
          return lot.unit;
      }
    };
    return lots.slice().sort((a, b) => (value(a) - value(b)) * sign || a.unit - b.unit || a.endMs - b.endMs);
  }

  function sortedSales(prices) {
    const cur = sorts.sales;
    const sign = cur.dir === "desc" ? -1 : 1;
    const value = (price) => {
      switch (cur.key) {
        case "amount":
          return price.amount;
        case "unit":
          return price.unit;
        case "total":
          return price.total;
        case "qlt":
          return price.qlt;
        case "time":
        default:
          return price.timeMs;
      }
    };
    return prices.slice().sort((a, b) => (value(a) - value(b)) * sign || b.timeMs - a.timeMs);
  }

  function lotsTable(item, liveLots) {
    const isArt = isArtifact(item);
    const nowMs = Date.now();
    const rows = sortedLots(liveLots)
      .map((lot) => {
        const soon = lot.endMs - nowMs < 3600 * 1000;
        const buyout = lot.buyoutPrice > 0 ? `<span class="auc-price-main">${money(lot.buyoutPrice)}</span>` : `<span class="auc-bid no">нет</span>`;
        let bid;
        if (lot.currentPrice > 0) bid = `<span class="auc-bid" title="Текущая ставка">${money(lot.currentPrice)}</span>`;
        else if (lot.startPrice > 0) bid = `<span class="auc-bid start" title="Стартовая цена">${money(lot.startPrice)}</span>`;
        else bid = `<span class="auc-bid no">—</span>`;
        const priceTitle = `Цена за штуку${lot.amount > 1 ? ` · лот ${lot.amount} шт. за ${money(lot.total)}` : ""}`;
        return `<tr>
          <td class="num nowrap" title="${esc(priceTitle)}"><span class="auc-price-main">${money(lot.unit)}</span></td>
          <td class="num nowrap" title="Сумма лота"><span class="auc-price-main">${money(lot.total)}</span></td>
          <td class="num">${fmt(lot.amount)}</td>
          ${
            isArt
              ? `<td><span class="auc-qlabel" title="Качество артефакта (qlt ${lot.qlt})"><i class="auc-qdot" style="--qc:${QUALITY[lot.qlt].color}"></i>${esc(QUALITY[lot.qlt].name)}</span></td>`
              : ""
          }
          <td class="nowrap" title="Выкуп">${buyout}</td>
          <td class="nowrap">${bid}</td>
          <td class="nowrap" title="Начало лота">${esc(fmtDate(lot.startMs, true))}</td>
          <td class="nowrap" title="Окончание лота">${esc(fmtDate(lot.endMs, true))}</td>
          <td class="nowrap" title="До окончания лота"><span class="auc-left${soon ? " is-soon" : ""}" data-left="${lot.endMs}">${esc(leftLabel(lot.endMs, nowMs))}</span></td>
        </tr>`;
      })
      .join("");

    return `<div class="auc-table-wrap"><table class="auc-table is-lots"><thead><tr>
      ${sortTh("lots", "unit", "Цена, ₽/шт", "num", "Цена за штуку")}
      ${sortTh("lots", "total", "Сумма лота", "num", "Полная цена лота")}
      ${sortTh("lots", "amount", "Кол-во", "num", "Количество предметов в лоте")}
      ${isArt ? sortTh("lots", "qlt", "Качество", "", "Качество артефакта (qlt)") : ""}
      <th>Выкуп</th>
      ${sortTh("lots", "bid", "Ставка", "", "Текущая ставка, иначе стартовая цена")}
      ${sortTh("lots", "start", "Начало", "", "Дата и время начала лота")}
      ${sortTh("lots", "end", "Окончание", "", "Дата и время окончания лота")}
      <th>Осталось</th>
    </tr></thead><tbody>${rows}</tbody></table></div>`;
  }

  function lotsCard(item, liveLots) {
    const parts = [];
    const right = detail.refreshInFlight
      ? detail.lotsBusy && detail.lotsDone
        ? "загружаю ещё…"
        : "обновляю…"
      : detail.lotsBusy && detail.lotsDone
        ? "загружаю ещё…"
        : detail.lotsDone || detail.lotsRaw > 0
          ? `${fmt(liveLots.length)}${detail.lotsHasMore ? "+" : ""} активно · в индексе API ${fmt(detail.lotsTotal)}`
          : "загрузка…";
    parts.push(`<div class="auc-sec-head"><h3>Активные лоты</h3><small>${esc(right)}</small></div>`);

    const firstLoading = !detail.lotsDone && detail.lotsBusy && !detail.lotsError;
    if (firstLoading) {
      parts.push(`<div class="auc-loading-line"><i class="auc-spinner"></i>Загружаю активные лоты…</div>`);
    } else if (detail.lotsError && !liveLots.length) {
      parts.push(errorBox(detail.lotsError, "retry-lots"));
    } else if (!liveLots.length) {
      parts.push(
        `<div class="auc-nothing">${
          detail.expiredHidden > 0
            ? `В индексе API ${fmt(detail.expiredHidden)} истёкших лотов — активных сейчас нет. Загляни в историю продаж.`
            : "Активных лотов сейчас нет. Загляни в историю продаж."
        }</div>`
      );
    } else {
      parts.push(lotsTable(item, liveLots));
      if (detail.lotsError) parts.push(`<div style="margin-top:10px">${errorBox(detail.lotsError, "retry-lots")}</div>`);
      const foot = [];
      foot.push(
        `<small>Цена за штуку — выкуп (если есть), иначе текущая ставка или старт, делённые на количество. Заголовки таблицы сортируют; истёкшие лоты скрываются автоматически${
          detail.expiredHidden ? ` (скрыто: ${fmt(detail.expiredHidden)})` : ""
        }.</small>`
      );
      if (detail.lotsHasMore) {
        foot.push(
          `<button type="button" class="btn ghost small" data-auc="lots-more" ${detail.lotsBusy ? "disabled" : ""}>${
            detail.lotsBusy ? `<span class="auc-spinner"></span> Загружаю…` : "Загрузить ещё лоты"
          }</button>`
        );
      }
      parts.push(`<div class="auc-card-foot">${foot.join("")}</div>`);
    }
    return `<article class="auc-card" id="auc-lots-card">${parts.join("")}</article>`;
  }

  function buildChart(item, prices) {
    const valid = prices.filter((price) => price.timeMs > 0 && price.unit > 0);
    if (!valid.length) return null;
    const chrono = valid.slice().sort((a, b) => a.timeMs - b.timeMs);
    const series = chrono.slice(-MAX_CHART_POINTS);
    const W = 760;
    const H = 250;
    const L = 66;
    const R = 14;
    const T = 14;
    const B = 30;
    const plotW = W - L - R;
    const plotH = H - T - B;
    const tMin = series[0].timeMs;
    const tMax = series[series.length - 1].timeMs;
    let lo = Infinity;
    let hi = -Infinity;
    for (const price of series) {
      if (price.unit < lo) lo = price.unit;
      if (price.unit > hi) hi = price.unit;
    }
    if (!(hi > 0) || !Number.isFinite(lo)) return null;
    if (hi === lo) {
      const pad = hi * 0.08 || 1;
      lo = Math.max(0, lo - pad);
      hi += pad;
    } else {
      const pad = (hi - lo) * 0.07;
      lo = Math.max(0, lo - pad);
      hi += pad;
    }
    const xOf = (t) => (tMax === tMin ? L + plotW / 2 : L + ((t - tMin) / (tMax - tMin)) * plotW);
    const yOf = (v) => T + (1 - (v - lo) / (hi - lo)) * plotH;
    const points = series.map((price) => ({ p: price, x: xOf(price.timeMs), y: yOf(price.unit) }));

    let grid = "";
    for (let i = 0; i <= 4; i++) {
      const value = lo + ((hi - lo) * i) / 4;
      const y = yOf(value);
      grid += `<line class="grid-line" x1="${L}" y1="${y.toFixed(1)}" x2="${W - R}" y2="${y.toFixed(1)}"/>`;
      grid += `<text class="axis-text" x="${L - 8}" y="${(y + 3.5).toFixed(1)}" text-anchor="end">${esc(shortMoney(value))}</text>`;
    }

    let xlabels = "";
    const span = tMax - tMin;
    const ticks = span > 0 ? 3 : 0;
    for (let i = 0; i <= ticks; i++) {
      const t = tMin + (span * i) / ticks;
      const x = xOf(t);
      const anchor = i === 0 ? "start" : i === ticks ? "end" : "middle";
      const label = span < 36 * 3600 * 1000 ? fmtDate(t, true) : fmtDate(t, false);
      xlabels += `<text class="axis-text" x="${x.toFixed(1)}" y="${H - 8}" text-anchor="${anchor}">${esc(label)}</text>`;
    }

    let trend = "";
    if (points.length >= 4) {
      const win = 15;
      const half = Math.floor(win / 2);
      const medPts = points.map((point, i) => {
        const from = Math.max(0, i - half);
        const to = Math.min(points.length, i + half + 1);
        const vals = points
          .slice(from, to)
          .map((entry) => entry.p.unit)
          .sort((a, b) => a - b);
        const mid = Math.floor(vals.length / 2);
        const med = vals.length % 2 ? vals[mid] : (vals[mid - 1] + vals[mid]) / 2;
        return `${point.x.toFixed(1)},${yOf(med).toFixed(1)}`;
      });
      trend = `<polyline class="trend" points="${medPts.join(" ")}"/>`;
    }

    const radius = points.length > 300 ? 1.9 : points.length > 120 ? 2.3 : 2.9;
    const art = isArtifact(item);
    const dots = points
      .map((point, i) => {
        const color = art ? QUALITY[point.p.qlt].color : GOLD;
        return `<circle class="auc-pt" data-pt="${i}" cx="${point.x.toFixed(1)}" cy="${point.y.toFixed(1)}" r="${radius}" fill="${color}"/>`;
      })
      .join("");

    // Невидимые увеличенные точки поверх графика: по ним удобно попадать мышью,
    // чтобы показать подсказку (сами точки слишком мелкие для точного наведения).
    const hits = points
      .map(
        (point, i) =>
          `<circle class="auc-hit" data-pt="${i}" cx="${point.x.toFixed(1)}" cy="${point.y.toFixed(1)}" r="${(radius + 5).toFixed(1)}"/>`
      )
      .join("");

    const svg = `<svg class="auc-chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="График цен продаж за штуку">${grid}${xlabels}${trend}${dots}${hits}</svg>`;
    return { svg, points };
  }

  function historyCard(item, prices) {
    const isArt = isArtifact(item);
    const parts = [];
    const right = detail.histDone
      ? `продаж всего: ${fmt(detail.histTotal)}${prices.length ? ` · загружено ${fmt(prices.length)}` : ""}`
      : detail.histBusy
        ? "загружаю…"
        : "";
    parts.push(`<div class="auc-sec-head"><h3>История продаж</h3><small>${esc(right)}</small></div>`);

    const firstLoading = !detail.histDone && detail.histBusy && !detail.histError && !prices.length;
    if (firstLoading) {
      parts.push(`<div class="auc-loading-line"><i class="auc-spinner"></i>Загружаю историю продаж…</div>`);
    } else if (detail.histError && !detail.histDone && !prices.length) {
      parts.push(errorBox(detail.histError, "retry-hist"));
    } else if (!prices.length && detail.histDone) {
      detail.chartPoints = [];
      parts.push(`<div class="auc-chart-empty">Продаж в истории пока нет — график появится, когда предмет купят на аукционе.</div>`);
    } else if (prices.length) {
      const chart = buildChart(item, prices);
      detail.chartPoints = chart ? chart.points : [];
      if (chart) {
        parts.push(`<div class="auc-chart-wrap">${chart.svg}</div>`);
        const legend = [];
        if (isArt) {
          for (const quality of QUALITY) legend.push(`<span><i style="--qc:${quality.color}"></i>${esc(quality.name)}</span>`);
        }
        if (detail.chartPoints.length >= 4) legend.push(`<span><i class="line"></i>скользящая медиана (15 продаж)</span>`);
        legend.push(`<span>цена за 1 шт.</span>`);
        parts.push(`<div class="auc-chart-legend">${legend.join("")}</div>`);
        if (prices.length > detail.chartPoints.length) {
          parts.push(`<p class="auc-q-note">На графике — последние ${fmt(detail.chartPoints.length)} из ${fmt(prices.length)} загруженных продаж; таблица ниже показывает все загруженные продажи.</p>`);
        }
      } else {
        parts.push(`<div class="auc-chart-empty">Недостаточно данных для графика.</div>`);
      }

      const sorted = sortedSales(prices);
      const rows = sorted
        .map(
          (price) => `<tr>
          <td class="nowrap">${esc(fmtDate(price.timeMs, true))}</td>
          <td class="num">${fmt(price.amount)}</td>
          <td class="num"><span class="auc-price-main">${money(price.unit)}</span></td>
          <td class="num">${money(price.total)}</td>
          ${
            isArt
              ? `<td><span class="auc-qlabel"><i class="auc-qdot" style="--qc:${QUALITY[price.qlt].color}"></i>${esc(QUALITY[price.qlt].name)}</span></td>`
              : ""
          }
        </tr>`
        )
        .join("");
      parts.push(
        `<div class="auc-sec-head" style="margin-top:16px"><h3>Продажи</h3><small>показаны все загруженные (${fmt(sorted.length)})${
          detail.histHasMore ? ` из ${fmt(detail.histTotal)}` : ""
        } · сортировка кликом по заголовку</small></div>`
      );
      parts.push(
        `<div class="auc-table-wrap"><table class="auc-table is-sales"><thead><tr>
          ${sortTh("sales", "time", "Время продажи", "", "Дата и время продажи")}
          ${sortTh("sales", "amount", "Кол-во", "num", "Количество предметов в лоте")}
          ${sortTh("sales", "unit", "Цена, ₽/шт", "num", "Цена за штуку")}
          ${sortTh("sales", "total", "Сумма лота", "num", "Полная сумма продажи")}
          ${isArt ? sortTh("sales", "qlt", "Качество", "", "Качество артефакта (qlt)") : ""}
        </tr></thead><tbody>${rows}</tbody></table></div>`
      );
      if (detail.histError) parts.push(`<div style="margin-top:10px">${errorBox(detail.histError, "retry-hist")}</div>`);
      if (detail.histHasMore) {
        parts.push(
          `<div class="auc-card-foot"><small>История идёт от новых продаж к старым. Загружено ${fmt(prices.length)} из ${fmt(detail.histTotal)}.</small><button type="button" class="btn ghost small" data-auc="hist-more" ${
            detail.histBusy ? "disabled" : ""
          }>${detail.histBusy ? `<span class="auc-spinner"></span> Загружаю…` : "Загрузить ещё продажи"}</button></div>`
        );
      } else if (!detail.histError) {
        parts.push(`<div class="auc-card-foot"><small>История загружена полностью: ${fmt(detail.histTotal)} продаж.</small></div>`);
      }
    }
    return `<article class="auc-card" id="auc-history-card">${parts.join("")}</article>`;
  }

  function detailMarkup(item) {
    const isArt = isArtifact(item);
    const nowMs = Date.now();
    const liveLots = detail.lots.filter((lot) => lot.endMs > nowMs);
    const prices = detail.prices;
    const [c1, c2] = groupColors(item);
    const tags = [];
    if (isArt) {
      tags.push(`<span class="auc-tag gold">Артефакт · качество лота (qlt)</span>`);
    } else {
      tags.push(`<span class="auc-tag">Ранг в базе: ${esc(rankLabel(item.rank))}</span>`);
      tags.push(`<span class="auc-tag">${esc(item.groupLabel)}</span>`);
    }
    const liveCount = `${fmt(detail.lotsLive)}${detail.lotsHasMore ? "+" : ""}`;
    tags.push(
      `<span class="auc-tag${detail.lotsLive > 0 ? " good" : ""}">${
        detail.lotsLive > 0
          ? `В продаже: ${liveCount}`
          : detail.lotsDone
            ? "Нет активных лотов"
            : detail.lotsError
              ? "Лоты не загрузились"
              : "Лоты загружаются…"
      }</span>`
    );
    const actionBusy = detail.refreshInFlight || detail.lotsBusy || detail.histBusy;

    const parts = [];
    parts.push(`<article class="auc-card">
      <div class="auc-item-head">
        <div class="auc-avatar" style="--c1:${c1};--c2:${c2}" aria-hidden="true">${esc(initialOf(item.name))}</div>
        <div class="auc-item-title">
          <div class="auc-crumb">${esc(item.groupLabel)} · ${esc(item.catLabel)} · ID ${esc(item.id)}</div>
          <h2>${esc(item.name)}</h2>
          <div class="auc-item-tags">${tags.join("")}</div>
        </div>
        <div class="auc-item-actions">
          <div class="auc-refresh-state" id="auc-refresh-state">${refreshStateMarkup(nowMs)}</div>
          <button type="button" class="btn ghost small" data-auc="refresh" ${
            actionBusy ? "disabled" : ""
          } title="Обновить лоты и историю продаж сейчас (автообновление — каждые 15 секунд)">${
            actionBusy ? `<span class="auc-spinner"></span> Обновляю…` : "Обновить"
          }</button>
        </div>
      </div>
      ${
        detail.refreshError
          ? `<div class="auc-refresh-error" role="status"><span>${esc(detail.refreshError)}</span><button type="button" class="auc-retry-btn" data-auc="refresh" ${
              actionBusy ? "disabled" : ""
            }>Обновить сейчас</button></div>`
          : ""
      }
    </article>`);

    // Две вкладки открытого предмета: активные лоты и история продаж.
    const lotsCount =
      detail.lotsDone || detail.lotsLive > 0
        ? `${fmt(detail.lotsLive)}${detail.lotsHasMore ? "+" : ""}`
        : detail.lotsBusy
          ? "…"
          : "—";
    const histCount =
      detail.histDone || detail.histTotal > 0 ? fmt(detail.histTotal) : detail.histBusy ? "…" : "—";
    const tabButton = (key, label, count) => {
      const active = detailTab === key;
      return `<button type="button" role="tab" id="auc-dtab-${key}" class="auc-dtab${active ? " active" : ""}" aria-selected="${active}" aria-controls="auc-dpanel-${key}" tabindex="${active ? "0" : "-1"}" data-auc="detail-tab" data-dtab="${key}"><span>${label}</span><small>${count}</small></button>`;
    };
    parts.push(`<div class="auc-dtabs" role="tablist" aria-label="Данные открытого предмета">
      ${tabButton("lots", "Активные лоты", lotsCount)}
      ${tabButton("history", "История продаж", histCount)}
    </div>`);

    if (detailTab === "history") {
      parts.push(`<div class="auc-dpanel" id="auc-dpanel-history" role="tabpanel" aria-labelledby="auc-dtab-history">${historyCard(
        item,
        prices
      )}</div>`);
    } else {
      parts.push(`<div class="auc-dpanel" id="auc-dpanel-lots" role="tabpanel" aria-labelledby="auc-dtab-lots">
        ${isArt ? qualityChips(item, liveLots, prices) : ""}
        ${statsMarkup(item, liveLots, prices)}
        ${lotsCard(item, liveLots)}
      </div>`);
    }
    return parts.join("");
  }

  function renderDetail() {
    const emptyEl = elById("auc-empty");
    const detailEl = elById("auc-detail");
    if (!emptyEl || !detailEl) return;
    hideTip();
    if (!detail.id || !detail.item) {
      emptyEl.hidden = false;
      emptyEl.innerHTML = emptyMarkup();
      detailEl.hidden = true;
      detailEl.innerHTML = "";
      detail.chartPoints = [];
      return;
    }
    emptyEl.hidden = true;
    emptyEl.innerHTML = "";
    detailEl.hidden = false;
    detailEl.innerHTML = detailMarkup(detail.item);
  }

  /* ---------------- подсказка на графике ---------------- */

  function hideTip() {
    const tip = elById("auc-tooltip");
    if (tip && !tip.hidden) tip.hidden = true;
  }

  function showTip(index, clientX, clientY) {
    const tip = elById("auc-tooltip");
    const point = detail.chartPoints[index];
    if (!tip || !point) {
      hideTip();
      return;
    }
    const price = point.p;
    const rows = [
      `<b>${esc(money(price.unit))} <small style="display:inline;font-weight:500">/шт</small></b>`,
      `<small>${esc(fmtDate(price.timeMs, true))} · ${esc(agoLabel(price.timeMs))}</small>`,
      `<div class="auc-tt-row"><span>Лот</span><span>${fmt(price.amount)} шт · ${esc(money(price.total))}</span></div>`
    ];
    if (detail.item && isArtifact(detail.item)) {
      rows.push(`<div class="auc-tt-row"><span>Качество</span><span>${esc(QUALITY[price.qlt].name)}</span></div>`);
    }
    tip.innerHTML = rows.join("");
    tip.hidden = false;
    const rect = tip.getBoundingClientRect();
    let left = clientX + 14;
    let top = clientY - rect.height - 12;
    if (left + rect.width > window.innerWidth - 8) left = clientX - rect.width - 14;
    if (left < 8) left = 8;
    if (top < 8) top = clientY + 16;
    if (top + rect.height > window.innerHeight - 8) top = Math.max(8, window.innerHeight - rect.height - 8);
    tip.style.left = `${left}px`;
    tip.style.top = `${top}px`;
  }

  /* ---------------- события ---------------- */

  function bindEvents() {
    if (domBound) return;
    domBound = true;

    // Поиск
    const searchInput = elById("auc-search");
    if (searchInput) {
      searchInput.addEventListener("input", () => {
        filters.q = searchInput.value.trim();
        const clearBtn = elById("auc-search-clear");
        if (clearBtn) clearBtn.hidden = searchInput.value.length === 0;
        viewLimit = CATALOG_PAGE;
        auto.error = "";
        renderCatalog();
        scheduleSearchVerify();
      });
      searchInput.addEventListener("keydown", (event) => {
        if (event.key === "Enter") {
          event.preventDefault();
          searchEnter();
        } else if (event.key === "Escape") {
          event.stopPropagation();
          searchInput.value = "";
          filters.q = "";
          const clearBtn = elById("auc-search-clear");
          if (clearBtn) clearBtn.hidden = true;
          auto.queue = [];
          renderCatalog();
        }
      });
    }
    const searchClear = elById("auc-search-clear");
    if (searchClear) {
      searchClear.addEventListener("click", () => {
        if (searchInput) {
          searchInput.value = "";
          searchInput.focus();
        }
        filters.q = "";
        searchClear.hidden = true;
        viewLimit = CATALOG_PAGE;
        auto.queue = [];
        renderCatalog();
      });
    }
    const candidates = elById("auc-candidates");
    if (candidates) {
      candidates.addEventListener("click", (event) => {
        const button = event.target.closest("[data-auc='verify']");
        if (button) manualVerify(button.dataset.id);
      });
    }

    // Фильтры
    const groupSel = elById("auc-filter-group");
    if (groupSel) {
      groupSel.addEventListener("change", () => {
        filters.group = groupSel.value;
        viewLimit = CATALOG_PAGE;
        renderCatalog();
      });
    }
    const raritySel = elById("auc-filter-rarity");
    if (raritySel) {
      raritySel.addEventListener("change", () => {
        filters.rarity = raritySel.value;
        viewLimit = CATALOG_PAGE;
        renderCatalog();
      });
    }
    const resetBtn = elById("auc-catalog-reset");
    if (resetBtn) {
      resetBtn.addEventListener("click", () => {
        filters.group = "all";
        filters.rarity = "all";
        filters.q = "";
        if (searchInput) searchInput.value = "";
        if (searchClear) searchClear.hidden = true;
        if (groupSel) groupSel.value = "all";
        if (raritySel) raritySel.value = "all";
        viewLimit = CATALOG_PAGE;
        auto.queue = [];
        auto.error = "";
        renderCatalog();
      });
    }
    const catalogEl = elById("auc-catalog");
    if (catalogEl) {
      catalogEl.addEventListener("click", (event) => {
        const row = event.target.closest("[data-auc='open']");
        if (row) openItem(row.dataset.id);
      });
    }
    const catalogMore = elById("auc-catalog-more");
    if (catalogMore) {
      catalogMore.addEventListener("click", () => {
        viewLimit += CATALOG_PAGE;
        renderCatalog();
      });
    }

    // Проверка категории
    const scanStart = elById("auc-scan-start");
    if (scanStart) scanStart.addEventListener("click", () => startScan());
    const scanStop = elById("auc-scan-stop");
    if (scanStop) scanStop.addEventListener("click", () => cancelScan());

    // Пустое состояние
    const emptyEl = elById("auc-empty");
    if (emptyEl) {
      emptyEl.addEventListener("click", (event) => {
        const button = event.target.closest("[data-auc='open']");
        if (button) openItem(button.dataset.id);
      });
    }

    // Детали предмета
    const detailEl = elById("auc-detail");
    if (detailEl) {
      detailEl.addEventListener("click", (event) => {
        const button = event.target.closest("[data-auc]");
        if (!button) return;
        const action = button.dataset.auc;
        if (action === "sort-lots") toggleSort("lots", button.dataset.key);
        else if (action === "sort-sales") toggleSort("sales", button.dataset.key);
        else if (action === "detail-tab") setDetailTab(button.dataset.dtab);
        else if (action === "refresh") reloadDetail();
        else if (action === "retry-lots") loadLots();
        else if (action === "lots-more") loadLots();
        else if (action === "retry-hist") loadHistory();
        else if (action === "hist-more") loadHistory();
      });
      detailEl.addEventListener("keydown", (event) => {
        if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
        const tab = event.target.closest("[data-auc='detail-tab']");
        if (!tab) return;
        event.preventDefault();
        const next = detailTab === "lots" ? "history" : "lots";
        setDetailTab(next);
        const focusEl = elById(`auc-dtab-${next}`);
        if (focusEl) focusEl.focus();
      });
      detailEl.addEventListener("mousemove", (event) => {
        const target = event.target;
        const node = target && typeof target.closest === "function" ? target.closest("[data-pt]") : null;
        if (node) showTip(Number(node.getAttribute("data-pt")), event.clientX, event.clientY);
        else hideTip();
      });
      detailEl.addEventListener("mouseleave", hideTip);
    }

    window.addEventListener("scroll", hideTip, true);
    window.addEventListener("resize", hideTip);
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState !== "hidden") tick();
    });
    // При переключении вкладок подсказка графика не должна оставаться на экране.
    document.querySelectorAll(".tab").forEach((tab) => tab.addEventListener("click", hideTip));
  }

  /* ---------------- запуск вкладки ---------------- */

  function activate() {
    bindEvents();
    started = true;
    renderWorkspace();
    if (tickTimer) clearInterval(tickTimer);
    tickTimer = setInterval(tick, 1000);
    tick();
  }

  window.AuctionTab = { activate };

  document.addEventListener("DOMContentLoaded", () => {
    bindEvents();
  });
})();
