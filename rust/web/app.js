"use strict";

const CALC_ITEMS = [
  { id: "slast", name: "Мякоть сластены", category: "мякоть", price: 8000, c1: "#8ec5ff", c2: "#3b82f6", img: "img/sweettooth.png" },
  { id: "sol", name: "Мякоть солевика", category: "мякоть", price: 1700, c1: "#d7e0e8", c2: "#7c8b99", img: "img/saltweed.png" },
  { id: "spirit", name: "Мякоть спиртня", category: "мякоть", price: 280, c1: "#d6a8ff", c2: "#a855f7", img: "img/spiritfruit.png" },
  { id: "kub", name: "Мякоть куборбуза", category: "мякоть", price: 260, c1: "#ff9f9f", c2: "#ef4444", img: "img/cubemelon.png" },
  { id: "limon", name: "Мякоть лимонника", category: "мякоть", price: 1500, c1: "#ffe680", c2: "#eab308", img: "img/lemongrass.png" },
  { id: "dust", name: "Аномальная пыль", category: "аномалия", price: 0, c1: "#9bf6b4", c2: "#22c55e", img: "img/dust.png" }
];

const PROFIT_ITEMS = [
  { id: "gas", name: "Газовый баллон", category: "предмет", price: 0, c1: "#8ec5ff", c2: "#3b82f6", img: "img/gas.png" },
  { id: "sugar", name: "Светящийся сахар", category: "клановый ресурс", price: 0, c1: "#7ce8f7", c2: "#06b6d4", img: "img/sugar.png" },
  { id: "telomerase", name: "Теломераза", category: "материал", price: 0, c1: "#ffe08a", c2: "#eab308", img: "img/telomerase.png" }
];

const ALL_ITEMS = [...CALC_ITEMS, ...PROFIT_ITEMS];

const STORAGE_KEY = "stalzone_calc_v1";

// The app used to have different ids for these two positions.
const LEGACY_IDS = { spirit: "spiriten", limon: "limoniy" };

const numberFormat = new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 2 });

let state;
let saveTimer = null;
let renderFrame = null;

const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => Array.from(document.querySelectorAll(selector));

/* ---------------- helpers ---------------- */

function parseNum(value) {
  const normalized = String(value ?? "").replace(",", ".");
  const num = parseFloat(normalized);
  return Number.isFinite(num) ? num : 0;
}

function round2(num) {
  return Math.round(num * 100) / 100;
}

function clamp(num, min, max) {
  return Math.min(max, Math.max(min, num));
}

function fmt(num) {
  return numberFormat.format(num);
}

function money(num) {
  return `${fmt(round2(num))} ₽`;
}

function signedMoney(num) {
  const value = round2(num);
  if (value > 0) return `+${money(value)}`;
  if (value < 0) return `−${money(Math.abs(value))}`;
  return money(0);
}

function setInputValue(input, value, zeroAsEmpty = true) {
  if (!input) return;
  const empty = zeroAsEmpty && (!value || value === 0);
  input.value = empty ? "" : String(value);
}

function itemArt(item, className = "item-icon") {
  return `<div class="${className}"><img src="${item.img}" alt="" draggable="false" /></div>`;
}

/* ---------------- state ---------------- */

function emptyQuantities(items = ALL_ITEMS) {
  const map = {};
  for (const item of items) map[item.id] = 0;
  return map;
}

function defaultState() {
  const prices = {};
  for (const item of ALL_ITEMS) prices[item.id] = item.price;

  return {
    activeTab: "calc",
    prices,
    calcQty: emptyQuantities(CALC_ITEMS),
    profitQty: emptyQuantities(PROFIT_ITEMS),
    profitPct: emptyQuantities(PROFIT_ITEMS),
    priceHistory: { gas: [], sugar: [], telomerase: [] },
    initialBalance: 0,
    onAccount: 0
  };
}

function savedValue(collection, id) {
  if (!collection || typeof collection !== "object") return undefined;
  if (Number.isFinite(+collection[id])) return collection[id];
  const legacy = LEGACY_IDS[id];
  if (legacy && Number.isFinite(+collection[legacy])) return collection[legacy];
  return undefined;
}

function loadState() {
  const base = defaultState();
  let saved = null;
  try {
    saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || "null");
  } catch {
    saved = null;
  }
  if (!saved || typeof saved !== "object") return base;

  if (saved.activeTab === "profit") base.activeTab = "profit";
  if (saved.activeTab === "auction") base.activeTab = "auction";

  for (const item of ALL_ITEMS) {
    const price = savedValue(saved.prices, item.id);
    if (price !== undefined) base.prices[item.id] = Math.max(0, +price);
  }

  for (const item of CALC_ITEMS) {
    const calcQty = savedValue(saved.calcQty, item.id);
    if (calcQty !== undefined) base.calcQty[item.id] = Math.max(0, +calcQty);
  }

  for (const item of PROFIT_ITEMS) {
    const profitQty = savedValue(saved.profitQty, item.id);
    const profitPct = savedValue(saved.profitPct, item.id);
    if (profitQty !== undefined) base.profitQty[item.id] = Math.max(0, +profitQty);
    if (profitPct !== undefined) base.profitPct[item.id] = clamp(+profitPct, 0, 100);
  }

  if (saved.priceHistory && typeof saved.priceHistory === "object") {
    for (const item of PROFIT_ITEMS) {
      const list = saved.priceHistory[item.id];
      if (Array.isArray(list)) {
        base.priceHistory[item.id] = list
          .map((value) => round2(+value))
          .filter((value) => Number.isFinite(value) && value > 0)
          .slice(0, 6);
      }
    }
  }

  if (Number.isFinite(+saved.initialBalance)) base.initialBalance = Math.max(0, +saved.initialBalance);
  if (Number.isFinite(+saved.onAccount)) base.onAccount = Math.max(0, +saved.onAccount);

  return base;
}

function save() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch {
    /* storage may be unavailable (private mode) — the calculator still works */
  }
}

function saveSoon() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(save, 180);
}

/* ---------------- totals ---------------- */

function calcPurchase() {
  let total = 0;
  let qty = 0;
  let positions = 0;

  for (const item of CALC_ITEMS) {
    const quantity = state.calcQty[item.id] || 0;
    const price = state.prices[item.id] || 0;
    total += quantity * price;
    qty += quantity;
    if (quantity > 0) positions += 1;
  }

  return { total, qty, positions };
}

function calcProfit() {
  let spent = 0;
  let fee = 0;
  let qty = 0;

  for (const item of PROFIT_ITEMS) {
    const quantity = state.profitQty[item.id] || 0;
    const price = state.prices[item.id] || 0;
    const pct = state.profitPct[item.id] || 0;
    const sum = quantity * price;
    spent += sum;
    fee += (sum * pct) / 100;
    qty += quantity;
  }

  const final = state.onAccount + spent - fee;
  const profit = final - state.initialBalance;

  return { spent, fee, final, profit, qty };
}

/* ---------------- rendering ---------------- */

function buildCalcGrid() {
  $("#calc-grid").innerHTML = CALC_ITEMS.map(
    (item) => `
      <article class="item-card" style="--c1:${item.c1};--c2:${item.c2}">
        <div class="card-top">
          ${itemArt(item)}
          <div class="item-title">
            <h3>${item.name}</h3>
            <span>${item.category}</span>
          </div>
        </div>

        <label class="field-label" for="price-${item.id}">Цена за 1 шт</label>
        <div class="money-input">
          <input id="price-${item.id}" data-price="${item.id}" type="number" inputmode="decimal" min="0" step="any" placeholder="0" />
          <span>₽</span>
        </div>

        <div class="field-label qty-label">Количество</div>
        <div class="stepper">
          <button type="button" data-step="-1" data-target="calcQty" data-id="${item.id}" aria-label="Уменьшить количество ${item.name}">−</button>
          <input data-cqty="${item.id}" type="number" inputmode="numeric" min="0" step="1" placeholder="0" aria-label="Количество ${item.name}" />
          <button type="button" data-step="1" data-target="calcQty" data-id="${item.id}" aria-label="Увеличить количество ${item.name}">+</button>
        </div>

        <div class="card-sum">
          <span>Сумма</span>
          <strong data-csum="${item.id}">0 ₽</strong>
        </div>
      </article>`
  ).join("");
}

function buildProfitRows() {
  $("#profit-rows").innerHTML = PROFIT_ITEMS.map(
    (item) => `
      <div class="p-row" data-row="${item.id}">
        <div class="p-item">
          ${itemArt(item, "p-thumb")}
          <span>${item.name}</span>
        </div>
        <div class="p-cell">
          <div class="price-picker">
            <input data-price="${item.id}" type="number" inputmode="decimal" min="0" step="any" placeholder="0" aria-label="Цена ${item.name}" title="Выбери ранее введённую цену или введи свою" />
            <button type="button" class="price-picker-btn" data-price-pick="${item.id}" aria-label="Выбрать цену ${item.name}">▾</button>
          </div>
        </div>
        <div class="p-cell">
          <input data-pqty="${item.id}" type="number" inputmode="numeric" min="0" step="1" placeholder="0" aria-label="Количество ${item.name}" />
        </div>
        <div class="p-cell">
          <input data-ppct="${item.id}" type="number" inputmode="decimal" min="0" max="100" step="any" placeholder="0" aria-label="Процент, который забирают, ${item.name}" />
        </div>
        <div class="p-fee" data-pfee="${item.id}">0 ₽</div>
        <div class="p-sum" data-psum="${item.id}">0 ₽</div>
      </div>`
  ).join("");
}

function syncAllInputs() {
  $$("[data-price]").forEach((input) => setInputValue(input, state.prices[input.dataset.price]));
  $$("[data-cqty]").forEach((input) => setInputValue(input, state.calcQty[input.dataset.cqty]));
  $$("[data-pqty]").forEach((input) => setInputValue(input, state.profitQty[input.dataset.pqty]));
  $$("[data-ppct]").forEach((input) => setInputValue(input, state.profitPct[input.dataset.ppct]));
  setInputValue($("#initial-balance"), state.initialBalance);
  setInputValue($("#on-account"), state.onAccount);
}

function syncPriceInputs(id, rawValue, source) {
  $$(`[data-price="${id}"]`).forEach((input) => {
    if (input !== source) input.value = rawValue;
  });
}

function updateAll() {
  const purchase = calcPurchase();
  const profit = calcProfit();

  $("#calc-total").textContent = money(purchase.total);
  $("#calc-sub").textContent = `${purchase.positions} из ${CALC_ITEMS.length} позиций · ${fmt(purchase.qty)} шт`;
  $("#calc-stat-pos").textContent = `${purchase.positions} / ${CALC_ITEMS.length}`;
  $("#calc-stat-qty").textContent = fmt(purchase.qty);

  $("#profit-total").textContent = money(profit.spent);
  $("#pr-spent").textContent = money(profit.spent);
  $("#pr-fee").textContent = money(profit.fee);
  $("#pr-final").textContent = money(profit.final);
  $("#pr-profit").textContent = signedMoney(profit.profit);
  $("#pr-profit-note").textContent = "конечный баланс − начальный";

  $("#profit-box").classList.toggle("is-up", profit.profit > 0);
  $("#profit-box").classList.toggle("is-down", profit.profit < 0);

  for (const item of CALC_ITEMS) {
    const price = state.prices[item.id] || 0;
    const quantity = state.calcQty[item.id] || 0;
    const sumEl = document.querySelector(`[data-csum="${item.id}"]`);
    if (sumEl) sumEl.textContent = money(quantity * price);
  }

  for (const item of PROFIT_ITEMS) {
    const price = state.prices[item.id] || 0;
    const quantity = state.profitQty[item.id] || 0;
    const pct = state.profitPct[item.id] || 0;
    const sum = quantity * price;
    const fee = (sum * pct) / 100;

    const sumEl = document.querySelector(`[data-psum="${item.id}"]`);
    if (sumEl) sumEl.textContent = money(sum);

    const feeEl = document.querySelector(`[data-pfee="${item.id}"]`);
    if (feeEl) {
      feeEl.textContent = fee > 0 ? `−${money(fee)}` : "0 ₽";
      feeEl.classList.toggle("has-fee", fee > 0);
    }
  }
}

function scheduleUpdate() {
  if (renderFrame !== null) return;
  renderFrame = requestAnimationFrame(() => {
    renderFrame = null;
    updateAll();
  });
}

/* ---------------- actions ---------------- */

let toastTimer = null;

function toast(message) {
  const el = $("#toast");
  el.textContent = message;
  el.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove("show"), 2400);
}

function switchTab(tab, { scroll = true } = {}) {
  closePriceMenu();
  state.activeTab = tab;
  $$(".tab").forEach((button) => button.classList.toggle("active", button.dataset.tab === tab));
  $$(".view").forEach((view) => view.classList.toggle("active", view.id === `view-${tab}`));
  const chip = $("#top-chip");
  if (chip) chip.textContent = tab === "auction" ? "АУКЦИОН · RU" : "МЯКОТЬ · СКУПКА";
  saveSoon();
  if (tab === "auction" && window.AuctionTab) window.AuctionTab.activate();
  if (scroll) window.scrollTo({ top: 0, behavior: "smooth" });
}

function calculate() {
  if (state.activeTab === "profit") {
    const { profit } = calcProfit();
    toast(`Профит: ${signedMoney(profit)}`);
    return;
  }

  const { total } = calcPurchase();
  const bar = $("#calc-summary");
  bar.classList.remove("pulse");
  void bar.offsetWidth;
  bar.classList.add("pulse");
  toast(`Итого к закупке: ${money(total)}`);
}

function buildProfitText() {
  const { spent, fee, final, profit, qty } = calcProfit();
  const lines = ["Stalzone — расчёт прибыли", ""];

  for (const item of PROFIT_ITEMS) {
    const quantity = state.profitQty[item.id] || 0;
    if (quantity <= 0) continue;
    const price = state.prices[item.id] || 0;
    const pct = state.profitPct[item.id] || 0;
    const suffix = pct > 0 ? ` · забирают ${fmt(pct)}%` : "";
    lines.push(`${item.name}: ${fmt(quantity)} × ${fmt(price)} = ${fmt(quantity * price)} ₽${suffix}`);
  }

  lines.push(
    "",
    `Всего предметов: ${fmt(qty)} шт`,
    `Начальный баланс: ${money(state.initialBalance)}`,
    `Закупка: ${money(spent)}`,
    `Забирают (%): ${money(fee)}`,
    `На счету: ${money(state.onAccount)}`,
    `Конечный баланс: ${money(final)}`,
    `Профит: ${signedMoney(profit)}`
  );

  return lines.join("\n");
}

function copyText(text, message = "Скопировано в буфер обмена") {
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.opacity = "0";
  document.body.appendChild(textarea);
  textarea.focus();
  textarea.select();

  let copied = false;
  try {
    copied = document.execCommand("copy");
  } catch {
    copied = false;
  }
  textarea.remove();

  if (!copied && navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).catch(() => {});
  }

  toast(message);
}

function plainNumber(num) {
  return String(round2(num));
}

function resetCalcQuantities() {
  for (const item of CALC_ITEMS) state.calcQty[item.id] = 0;
  $$("[data-cqty]").forEach((input) => setInputValue(input, 0));
  updateAll();
  saveSoon();
  toast("Количества сброшены");
}

function resetProfit() {
  for (const item of PROFIT_ITEMS) {
    state.profitQty[item.id] = 0;
    state.profitPct[item.id] = 0;
  }
  $$("[data-pqty]").forEach((input) => setInputValue(input, 0));
  $$("[data-ppct]").forEach((input) => setInputValue(input, 0));
  updateAll();
  saveSoon();
  toast("Количества и проценты сброшены");
}

function rememberPrice(id, value) {
  if (!PROFIT_ITEMS.some((item) => item.id === id)) return;

  const price = round2(value);
  if (!Number.isFinite(price) || price <= 0) return;

  const list = state.priceHistory[id] || [];
  state.priceHistory[id] = [price, ...list.filter((entry) => entry !== price)].slice(0, 6);
}

/* ---------------- price picker ---------------- */

let priceMenu = null;
let priceMenuInput = null;

function ensurePriceMenu() {
  if (priceMenu) return priceMenu;

  priceMenu = document.createElement("div");
  priceMenu.className = "price-menu";
  priceMenu.hidden = true;

  priceMenu.addEventListener("click", (event) => {
    const option = event.target.closest("button[data-value]");
    if (!option || !priceMenuInput) return;

    const value = Number(option.dataset.value);
    priceMenuInput.value = String(value);
    priceMenuInput.dispatchEvent(new Event("input", { bubbles: true }));
    priceMenuInput.dispatchEvent(new Event("change", { bubbles: true }));
    closePriceMenu();
  });

  document.body.appendChild(priceMenu);
  return priceMenu;
}

function closePriceMenu() {
  if (!priceMenu || priceMenu.hidden) return;
  priceMenu.hidden = true;
  priceMenuInput = null;
}

function openPriceMenu(button) {
  const id = button.dataset.pricePick;
  const input = document.querySelector(`[data-price="${id}"]`);
  if (!input || !PROFIT_ITEMS.some((item) => item.id === id)) return;

  const menu = ensurePriceMenu();
  const history = state.priceHistory[id] || [];
  priceMenuInput = input;
  menu.innerHTML = "";

  if (history.length === 0) {
    const empty = document.createElement("div");
    empty.className = "price-menu-empty";
    empty.textContent = "Введи цену — она запомнится";
    menu.appendChild(empty);
  } else {
    for (const value of history) {
      const option = document.createElement("button");
      option.type = "button";
      option.dataset.value = String(value);
      option.textContent = money(value);
      menu.appendChild(option);
    }
  }

  const manual = document.createElement("button");
  manual.type = "button";
  manual.className = "price-menu-manual";
  manual.textContent = "Ввести вручную";
  manual.addEventListener("click", () => {
    closePriceMenu();
    input.focus();
  });
  menu.appendChild(manual);

  menu.hidden = false;

  const rect = button.getBoundingClientRect();
  const width = menu.offsetWidth;
  const height = menu.offsetHeight;
  const left = Math.min(Math.max(8, rect.right - width), window.innerWidth - width - 8);
  const top = rect.bottom + 6 + height > window.innerHeight - 8
    ? rect.top - height - 6
    : rect.bottom + 6;

  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
}

/* ---------------- events ---------------- */

function bindEvents() {
  $$(".tab").forEach((button) => {
    button.addEventListener("click", () => switchTab(button.dataset.tab));
  });

  document.addEventListener("input", (event) => {
    const target = event.target;
    if (!(target instanceof HTMLInputElement)) return;

    let changed = false;

    if (target.dataset.price !== undefined) {
      const id = target.dataset.price;
      state.prices[id] = Math.max(0, parseNum(target.value));
      syncPriceInputs(id, target.value, target);
      changed = true;
    } else if (target.dataset.cqty !== undefined) {
      state.calcQty[target.dataset.cqty] = round2(Math.max(0, parseNum(target.value)));
      changed = true;
    } else if (target.dataset.pqty !== undefined) {
      state.profitQty[target.dataset.pqty] = round2(Math.max(0, parseNum(target.value)));
      changed = true;
    } else if (target.dataset.ppct !== undefined) {
      state.profitPct[target.dataset.ppct] = clamp(parseNum(target.value), 0, 100);
      changed = true;
    } else if (target.id === "initial-balance") {
      state.initialBalance = Math.max(0, parseNum(target.value));
      changed = true;
    } else if (target.id === "on-account") {
      state.onAccount = Math.max(0, parseNum(target.value));
      changed = true;
    }

    if (changed) {
      scheduleUpdate();
      saveSoon();
    }
  });

  document.addEventListener("change", (event) => {
    const target = event.target;
    if (!(target instanceof HTMLInputElement) || target.type !== "number") return;

    if (target.dataset.price !== undefined) {
      setInputValue(target, state.prices[target.dataset.price]);
      rememberPrice(target.dataset.price, state.prices[target.dataset.price]);
    } else if (target.dataset.cqty !== undefined) {
      setInputValue(target, state.calcQty[target.dataset.cqty]);
    } else if (target.dataset.pqty !== undefined) {
      setInputValue(target, state.profitQty[target.dataset.pqty]);
    } else if (target.dataset.ppct !== undefined) {
      setInputValue(target, state.profitPct[target.dataset.ppct]);
    } else if (target.id === "initial-balance") {
      setInputValue(target, state.initialBalance);
    } else if (target.id === "on-account") {
      setInputValue(target, state.onAccount);
    }

    updateAll();
    saveSoon();
  });

  document.addEventListener("click", (event) => {
    const pickerButton = event.target.closest("button[data-price-pick]");
    if (pickerButton) {
      event.preventDefault();
      openPriceMenu(pickerButton);
      return;
    }

    if (priceMenu && !priceMenu.hidden && !event.target.closest(".price-menu")) {
      closePriceMenu();
    }

    const stepper = event.target.closest("button[data-step]");

    if (stepper) {
      const id = stepper.dataset.id;
      const field = stepper.dataset.target;
      const delta = Number(stepper.dataset.step);
      const collection = state[field];
      if (!collection) return;

      collection[id] = round2(Math.max(0, (collection[id] || 0) + delta));

      const input =
        field === "calcQty"
          ? document.querySelector(`[data-cqty="${id}"]`)
          : document.querySelector(`[data-pqty="${id}"]`);

      setInputValue(input, collection[id]);
      updateAll();
      saveSoon();
      return;
    }

    switch (event.target.id) {
      case "calc-copy":
        copyText(
          plainNumber(calcPurchase().total),
          `Итого скопировано: ${money(calcPurchase().total)}`
        );
        break;
      case "calc-reset":
        resetCalcQuantities();
        break;
      case "calc-apply":
        calculate();
        break;
      case "profit-copy":
        copyText(buildProfitText());
        break;
      case "profit-reset":
        resetProfit();
        break;
      default:
        break;
    }
  });

  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      closePriceMenu();
      return;
    }

    if (event.key !== "Enter" || !(event.target instanceof HTMLInputElement)) return;
    // The auction tab handles Enter on its own inputs.
    if (event.target.closest("#view-auction")) return;
    event.preventDefault();
    calculate();
  });

  window.addEventListener("scroll", closePriceMenu, true);

  window.addEventListener("beforeunload", save);
}

/* ---------------- init ---------------- */

function init() {
  state = loadState();

  buildCalcGrid();
  buildProfitRows();
  syncAllInputs();
  updateAll();
  bindEvents();

  switchTab(state.activeTab, { scroll: false });
}

document.addEventListener("DOMContentLoaded", init);
