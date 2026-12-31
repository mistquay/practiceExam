// 学习台：按「我的考试范围」展示进度、继续练习、学习概况、快速练习与最近模拟考试。
// 未设置范围（或 ?setup=1）时先引导设置。
import { getCatalog, getOverview } from "../api/catalog.js";
import { fetchPracticeFilters } from "../api/practice.js";
import { listMyExams } from "../api/exam.js";
import { loadProfile, cachedProfile, profileLabel, syncProfile } from "../state/profile.js";
import { peekCache } from "../state/cache.js";
import { loadPracticeDraft, clearPracticeDraft } from "../state/practice-draft.js";
import { getUser } from "../state/session.js";
import { renderOnboard } from "../components/onboard.js";
import { scopeParams, myScope, practicePath, scopeSubjects } from "../components/scope.js";
import { subjectProgress, progressState, STATE_TEXT } from "../components/progress.js";
import { h, mount, loading, errorBox, fmtDateTime } from "../components/dom.js";
import { countUp } from "../components/motion.js";
import { loadPrefs, savePrefs, clampCount, MAX_COUNT } from "../state/home-prefs.js";
import { onBack } from "../components/back-close.js";

const QTYPE_OPTIONS = [
  ["单选题", "单选"],
  ["多选题", "多选"],
  ["判断题", "判断"],
  ["简答题", "简答"],
];
const COUNT_PRESETS = [10, 20, 50, 100];
const ORDER_OPTIONS = [
  ["sequence", "顺序"],
  ["random", "随机"],
];
const SOURCE_OPTIONS = [
  ["unpracticed", "只练新题"],
  ["all", "全部题目"],
];
export async function render(view, { navigate, query }) {
  const cached = cachedProfile();
  const hasWarmData = !!(cached?.profile
    && peekCache(`catalog:${cached.bank_id}`, 15000)
    && peekCache(`overview:${cached.bank_id}`, 15000));
  if (!hasWarmData) mount(view, loading());
  let data;
  try { data = await loadProfile(); }
  catch (err) { mount(view, errorBox(err)); return; }

  if (!data.profile || query.get("setup") === "1") {
    renderOnboard(view, { data, onDone: () => navigate("/"),
      onCancel: data.profile ? () => navigate("/") : null });
    return;
  }

  let catalog, overview;
  try { [catalog, overview] = await Promise.all([getCatalog(data.bank_id), getOverview(data.bank_id)]); }
  catch (err) { mount(view, errorBox(err)); return; }
  data = syncProfile(data, catalog.profile);
  if (!catalog.scope) {
    // 题库重导后原专业已不存在：重新设置
    renderOnboard(view, { data, onDone: () => navigate("/") });
    return;
  }

  const scope = myScope(data);
  const scopeTypes = catalog.scope.types || {};
  const availableTypes = QTYPE_OPTIONS.map(([t]) => t).filter((t) => (scopeTypes[t] || 0) > 0);
  const prefs = loadPrefs(scopeTypes);

  const rows = outlineRows(catalog);
  const n = catalog.scope.question_count;
  const totals = { n, done: catalog.scope.practiced };
  const tip = h("div", { class: "tip", role: "tooltip" });
  const outlineBody = h("tbody");
  const quickCounts = {};
  let quickReqId = 0;
  let resumeSubEl = null;
  let resumeMainEl = null;
  let notifyPrefs = () => {};
  const prefSyncers = []; // 手机首卡和设置抽屉跟着同一份设置刷新
  let sheet = null;

  const banner = h("div");
  showExamBanner(banner, navigate, overview.ongoing_exams);

  mount(view,
    banner,
    mobileHero(),
    h("div", { class: "home" },
      h("div", { class: "home-main" },
        planCard(),
        outlineCard()),
      h("aside", { class: "home-side", "aria-label": "学习概况" },
        kpiCard(),
        quickCard(),
        examCard())));
  document.body.append(tip); // 悬浮提示按视口定位，挂到 body
  countUp(view);
  syncQuickDynamic();
  fillQuickCounts();

  function qtypesText() {
    if (!prefs.qtypes.length) return "全部题型";
    return prefs.qtypes
      .map((t) => QTYPE_OPTIONS.find(([code]) => code === t)?.[1] || t)
      .join("/");
  }

  function orderText() {
    return prefs.order === "random" ? "随机" : "顺序";
  }

  function sourceText() {
    return prefs.source === "all" ? "范围内全部题目" : "范围内未练新题";
  }

  function selectedPoolTotal() {
    if (!prefs.qtypes.length) return totals.n;
    return prefs.qtypes.reduce((sum, t) => sum + (scopeTypes[t] || 0), 0);
  }

  function syncPrimaryCta() {
    if (resumeSubEl) resumeSubEl.textContent = `${sourceText()} · ${qtypesText()} · ${orderText()}`;
    if (resumeMainEl) resumeMainEl.textContent = `开始练习 · ${prefs.count} 题`;
  }

  function syncQuickDynamic() {
    const rnd = quickCounts.random;
    if (rnd) {
      const poolN = selectedPoolTotal();
      const actual = Math.min(prefs.count, poolN);
      if (rnd.titleEl) rnd.titleEl.textContent = `随机 ${prefs.count} 题`;
      if (rnd.subEl) rnd.subEl.textContent = prefs.qtypes.length ? `从所选${qtypesText()}随机抽` : "从整个范围随机抽";
      rnd.el.textContent = String(actual);
      rnd.btn.disabled = poolN === 0;
    }
  }

  /* ---------- 考试范围进度与练习设置 ---------- */
  function prefsBar() {
    const allChip = h("button", {
      type: "button",
      class: "chip",
      "aria-pressed": String(prefs.qtypes.length === 0),
      onclick: () => {
        if (!prefs.qtypes.length) return;
        prefs.qtypes = [];
        onPrefsChange({ qtypesChanged: true });
      },
    }, "全部");

    const typeChips = QTYPE_OPTIONS.map(([code, label]) => {
      const cnt = scopeTypes[code] || 0;
      const btn = h("button", {
        type: "button",
        class: "chip",
        disabled: cnt === 0,
        "aria-pressed": String(prefs.qtypes.includes(code)),
        onclick: () => {
          if (cnt === 0) return;
          const next = new Set(prefs.qtypes);
          if (next.has(code)) next.delete(code);
          else next.add(code);
          // 全选或全部取消均归一化为「全部题型」
          prefs.qtypes = next.size === 0 || next.size >= availableTypes.length
            ? []
            : availableTypes.filter((t) => next.has(t));
          onPrefsChange({ qtypesChanged: true });
        },
      }, label, h("span", { class: "num" }, String(cnt)));
      return { code, btn };
    });

    const countChips = COUNT_PRESETS.map((num) => {
      const btn = h("button", {
        type: "button",
        class: "chip",
        "aria-pressed": String(prefs.count === num),
        onclick: () => {
          prefs.count = num;
          countInput.value = String(num);
          onPrefsChange({ qtypesChanged: false });
        },
      }, `${num} 题`);
      return { num, btn };
    });

    const countInput = h("input", {
      type: "number",
      class: "input pref-count-input",
      min: 1,
      max: MAX_COUNT,
      step: 1,
      inputmode: "numeric",
      value: String(prefs.count),
      "aria-label": "自定义练习题量（1到200）",
      oninput: () => {
        const raw = Number(countInput.value);
        if (Number.isInteger(raw) && raw >= 1 && raw <= MAX_COUNT) {
          prefs.count = raw;
          onPrefsChange({ qtypesChanged: false, keepInput: true });
        }
      },
      onblur: () => {
        prefs.count = clampCount(countInput.value);
        countInput.value = String(prefs.count);
        onPrefsChange({ qtypesChanged: false });
      },
    });

    const sourceBtns = SOURCE_OPTIONS.map(([val, label]) => {
      const btn = h("button", {
        type: "button",
        "aria-pressed": String(prefs.source === val),
        onclick: () => {
          if (prefs.source === val) return;
          prefs.source = val;
          onPrefsChange({ qtypesChanged: false });
        },
      }, label);
      return { val, btn };
    });

    const orderBtns = ORDER_OPTIONS.map(([val, label]) => {
      const btn = h("button", {
        type: "button",
        "aria-pressed": String(prefs.order === val),
        onclick: () => {
          if (prefs.order === val) return;
          prefs.order = val;
          onPrefsChange({ qtypesChanged: false });
        },
      }, label);
      return { val, btn };
    });

    notifyPrefs = onPrefsChange;
    function onPrefsChange({ qtypesChanged, keepInput = false }) {
      allChip.setAttribute("aria-pressed", String(prefs.qtypes.length === 0));
      typeChips.forEach(({ code, btn }) => btn.setAttribute("aria-pressed", String(prefs.qtypes.includes(code))));
      countChips.forEach(({ num, btn }) => btn.setAttribute("aria-pressed", String(prefs.count === num)));
      if (!keepInput) countInput.value = String(prefs.count);
      sourceBtns.forEach(({ val, btn }) => btn.setAttribute("aria-pressed", String(prefs.source === val)));
      orderBtns.forEach(({ val, btn }) => btn.setAttribute("aria-pressed", String(prefs.order === val)));
      savePrefs(prefs);
      prefSyncers.forEach((fn) => fn());
      syncPrimaryCta();
      syncQuickDynamic();
      if (qtypesChanged) fillQuickCounts();
    }

    return h("div", { class: "practice-prefs", role: "region", "aria-label": "练习题型、题量与出题设置" },
      h("div", { class: "pref-row" },
        h("span", { class: "pref-label" }, "题型"),
        h("div", { class: "chips", role: "group", "aria-label": "选择练习题型" }, allChip, typeChips.map((x) => x.btn))),
      h("div", { class: "pref-row" },
        h("span", { class: "pref-label" }, "题量"),
        h("div", { class: "pref-controls" },
          h("div", { class: "chips", role: "group", "aria-label": "选择练习题量" }, countChips.map((x) => x.btn)),
          h("label", { class: "pref-custom" },
            h("span", { class: "hint" }, "自定义"),
            countInput,
            h("span", { class: "hint" }, "题")))),
      h("div", { class: "pref-row" },
        h("span", { class: "pref-label" }, "出题"),
        h("div", { class: "pref-controls" },
          h("div", { class: "seg", role: "group", "aria-label": "出题范围" }, sourceBtns.map((x) => x.btn)),
          h("div", { class: "seg pref-order", role: "group", "aria-label": "出题顺序" }, orderBtns.map((x) => x.btn)))));
  }

  function planCard() {
    const name = getUser()?.name || "";
    const pct = totals.n ? Math.round(totals.done / totals.n * 100) : 0;
    const draft = loadPracticeDraft();
    let resume;
    if (draft && String(draft.bankId) === String(data.bank_id)) {
      resume = h("button", { type: "button", class: "resume", onclick: () => navigate("/practice?resume=1") },
        h("span", null, h("small", null, "继续上次练习"),
          h("b", null, `第 ${Math.max(0, draft.ids.indexOf(draft.currentId)) + 1} / ${draft.ids.length} 题`)),
        h("span", { class: "go", "aria-hidden": "true" }, h("span", { class: "icon", "data-icon": "arrow" })));
    } else {
      resumeSubEl = h("small", null, `${sourceText()} · ${qtypesText()} · ${orderText()}`);
      resumeMainEl = h("b", null, `开始练习 · ${prefs.count} 题`);
      resume = h("button", { type: "button", class: "resume",
        onclick: () => navigate(practicePath(scope, {
          source: prefs.source, order: prefs.order, count: prefs.count, qtypes: prefs.qtypes,
        })) },
        h("span", null, resumeSubEl, resumeMainEl),
        h("span", { class: "go", "aria-hidden": "true" }, h("span", { class: "icon", "data-icon": "arrow" })));
    }
    return h("section", { class: "card plan", "aria-labelledby": "plan-title" },
      h("h1", { id: "plan-title" }, scope.outsourcing ? profileLabel(data) : `${greeting()}${name ? `，${name}` : ""}`),
      h("p", { class: "plan-lead" }, scope.outsourcing ? null : ["你的考试范围是 ", h("b", null, profileLabel(data)), "："], "共 ",
        h("b", { class: "num" }, rows.length), " 个题库文件、", h("b", { class: "num" }, totals.n), " 道题，已练 ",
        h("b", { class: "num" }, totals.done), " 道，还有 ", h("b", { class: "num" }, totals.n - totals.done), " 道没做过。"),
      h("div", { class: "strip-wrap" },
        h("div", { class: "strip-top" },
          h("div", { class: "big", "data-count": pct }, pct, h("small", null, "% 已练")),
          h("div", { class: "legend", "aria-hidden": "true" },
            legend("var(--ok)", "已掌握"), legend("var(--primary)", "练习中"),
            legend("var(--warn)", "正确率低于 70%"), legend("var(--todo)", "未练"))),
        strip(),
        scale()),
      prefsBar(),
      h("div", { class: "actions" }, resume,
        draft ? h("button", { type: "button", class: "btn btn-ghost btn-sm",
          onclick: () => { clearPracticeDraft(); navigate("/"); } }, "结束上次练习") : null,
        h("button", { type: "button", class: "btn btn-outline", onclick: () => navigate("/mock") }, "按考试范围模拟考试")));
  }

  /* ---------- 手机首卡：范围、圆环、继续练习、常用设置、概况（电脑上隐藏，电脑仍用 planCard） ---------- */
  function mobileHero() {
    const name = getUser()?.name || "";
    const draft = loadPracticeDraft();
    const resumable = draft && String(draft.bankId) === String(data.bank_id);
    const pct = totals.n ? Math.round(totals.done / totals.n * 100) : 0;
    // 已练题数按文件状态归类（同一题在两个文件里时各算一次）；未练 = 范围去重总数 - 已练
    const sum = { done: 0, doing: 0, weak: 0 };
    rows.forEach((r) => {
      const st = progressState(r);
      if (st === "done") sum.done += r.practiced;
      else if (st === "weak") sum.weak += r.practiced;
      else sum.doing += r.practiced;
    });
    const segs = [["var(--ok)", sum.done], ["var(--primary)", sum.doing], ["var(--warn)", sum.weak]];
    const startSub = h("small");
    const startMain = h("b");
    const go = resumable
      ? h("button", { type: "button", class: "m-go", onclick: () => navigate("/practice?resume=1") },
        h("span", { class: "m-go-ic", "aria-hidden": "true" }, h("span", { class: "icon", "data-icon": "play" })),
        h("span", { class: "m-go-t" }, h("b", null, "继续上次练习"),
          h("small", null, `第 ${Math.max(0, draft.ids.indexOf(draft.currentId)) + 1} / ${draft.ids.length} 题`)),
        h("span", { class: "icon", "data-icon": "arrow", "aria-hidden": "true" }))
      : h("button", { type: "button", class: "m-go", onclick: () => navigate(practicePath(scope, {
        source: prefs.source, order: prefs.order, count: prefs.count, qtypes: prefs.qtypes })) },
      h("span", { class: "m-go-ic", "aria-hidden": "true" }, h("span", { class: "icon", "data-icon": "play" })),
      h("span", { class: "m-go-t" }, startMain, startSub),
      h("span", { class: "icon", "data-icon": "arrow", "aria-hidden": "true" }));
    const segBtn = (label, on, set) => {
      const btn = h("button", { type: "button", onclick: () => { set(); notifyPrefs({ qtypesChanged: false }); } }, label);
      prefSyncers.push(() => btn.setAttribute("aria-pressed", String(on())));
      return btn;
    };
    const typeLine = h("span");
    prefSyncers.push(() => {
      startMain.textContent = `开始练习 · ${prefs.count} 题`;
      mount(startSub, nw(`${sourceText()} · ${qtypesText()} · ${orderText()}`));
      typeLine.textContent = `题型：${prefs.qtypes.length ? qtypesText() : "全部"}${COUNT_PRESETS.includes(prefs.count) ? "" : ` · 自定义 ${prefs.count} 题`}`;
    });
    const hero = h("section", { class: "card m-hero m-only", "aria-label": "当前范围与进度" },
      scope.outsourcing ? null : h("p", { class: "m-greet" }, `${greeting()}${name ? `，${name}` : ""}`),
      h("div", { class: "m-scope" },
        h("div", null, h("span", { class: "m-label" }, "考试范围"), h("b", null, nw(profileLabel(data))),
          h("span", { class: "m-meta" }, `${rows.length} 个题库文件 · ${totals.n} 道题`)),
        h("button", { type: "button", class: "btn btn-ghost btn-sm", onclick: () => navigate("/?setup=1") }, "修改")),
      h("div", { class: "m-ring-row" },
        ring(pct, segs),
        h("ul", { class: "m-legend" },
          legendItem("var(--ok)", "已掌握", sum.done), legendItem("var(--primary)", "练习中", sum.doing),
          legendItem("var(--warn)", "正确率低于 70%", sum.weak), legendItem("var(--todo)", "未练", totals.n - totals.done))),
      go,
      h("div", { class: "m-qset", role: "group", "aria-label": "练习设置" },
        h("div", { class: "seg m-seg-count", role: "group", "aria-label": "题量" },
          COUNT_PRESETS.map((num) => segBtn(`${num} 题`, () => prefs.count === num, () => { prefs.count = num; }))),
        h("div", { class: "seg", role: "group", "aria-label": "出题范围" },
          SOURCE_OPTIONS.map(([val, label]) => segBtn(label, () => prefs.source === val, () => { prefs.source = val; }))),
        h("div", { class: "seg", role: "group", "aria-label": "出题顺序" },
          ORDER_OPTIONS.map(([val, label]) => segBtn(label, () => prefs.order === val, () => { prefs.order = val; })))),
      h("button", { type: "button", class: "m-setline", onclick: openSheet, "aria-haspopup": "dialog" },
        typeLine, h("span", { class: "m-setline-go" }, "题型和自定义题量")),
      resumable ? h("div", { class: "m-end" }, h("button", { type: "button", class: "btn btn-ghost btn-sm",
        onclick: () => { clearPracticeDraft(); navigate("/"); } }, "结束上次练习")) : null,
      h("div", { class: "kpis m-kpis", "aria-label": "学习概况" }, kpiItems()));
    prefSyncers.forEach((fn) => fn());
    return hero;
  }

  /** 题型、自定义题量的底部抽屉（手机）：挂到 body，遮罩 / Esc / 返回键关闭 */
  function openSheet(e) {
    if (sheet) return;
    const opener = e.currentTarget;
    const all = h("button", { type: "button", class: "chip", onclick: () => { prefs.qtypes = []; notifyPrefs({ qtypesChanged: true }); } }, "全部",
      h("span", { class: "num" }, String(totals.n)));
    const types = QTYPE_OPTIONS.map(([code, label]) => {
      const cnt = scopeTypes[code] || 0;
      const btn = h("button", { type: "button", class: "chip", disabled: cnt === 0, onclick: () => {
        const next = new Set(prefs.qtypes);
        if (next.has(code)) next.delete(code);
        else next.add(code);
        prefs.qtypes = next.size === 0 || next.size >= availableTypes.length ? [] : availableTypes.filter((t) => next.has(t));
        notifyPrefs({ qtypesChanged: true });
      } }, label, h("span", { class: "num" }, String(cnt)));
      return { code, btn };
    });
    const custom = h("input", { type: "number", class: "input pref-count-input", min: 1, max: MAX_COUNT, step: 1, inputmode: "numeric",
      value: String(prefs.count), "aria-label": "自定义练习题量（1到200）",
      oninput: () => {
        const raw = Number(custom.value);
        if (Number.isInteger(raw) && raw >= 1 && raw <= MAX_COUNT) { prefs.count = raw; notifyPrefs({ qtypesChanged: false }); }
      },
      onblur: () => { prefs.count = clampCount(custom.value); custom.value = String(prefs.count); notifyPrefs({ qtypesChanged: false }); } });
    const sync = () => {
      all.setAttribute("aria-pressed", String(prefs.qtypes.length === 0));
      types.forEach(({ code, btn }) => btn.setAttribute("aria-pressed", String(prefs.qtypes.includes(code))));
      if (document.activeElement !== custom) custom.value = String(prefs.count);
    };
    prefSyncers.push(sync);
    sync();
    const done = h("button", { type: "button", class: "btn btn-primary", onclick: () => close() }, "完成");
    const panel = h("div", { class: "m-sheet m-only", role: "dialog", "aria-modal": "true", "aria-labelledby": "m-sheet-title" },
      h("div", { class: "m-sheet-head" }, h("h2", { id: "m-sheet-title" }, "练习设置"),
        h("button", { type: "button", class: "icon-btn", "aria-label": "关闭", onclick: () => close() }, h("span", { class: "icon", "data-icon": "close" }))),
      h("div", { class: "m-sheet-body" },
        h("h3", null, "题型", h("small", null, "可多选，全选或全不选都算全部")),
        h("div", { class: "chips", role: "group", "aria-label": "选择练习题型" }, all, types.map((x) => x.btn)),
        h("h3", null, "自定义题量"),
        h("label", { class: "pref-custom" }, custom, h("span", { class: "hint" }, "题（1–200）")),
        h("p", { class: "hint" }, "题量 10 / 20 / 50 / 100、只练新题或全部、顺序或随机在首卡上直接点。")),
      h("div", { class: "m-sheet-foot" }, done));
    const scrim = h("div", { class: "m-sheet-scrim m-only", onclick: () => close() });
    const onKey = (ev) => { if (ev.key === "Escape") close(); };
    document.body.append(scrim, panel);
    document.addEventListener("keydown", onKey);
    const release = onBack(() => close());
    done.focus({ preventScroll: true });
    function close() {
      if (!sheet) return;
      sheet = null;
      prefSyncers.splice(prefSyncers.indexOf(sync), 1);
      document.removeEventListener("keydown", onKey);
      scrim.remove();
      panel.remove();
      release();
      if (opener.isConnected) opener.focus({ preventScroll: true });
    }
    sheet = { close };
  }

  function bigOnes() {
    return rows.filter((r) => r.n / Math.max(1, totals.n) > 0.12);
  }

  function orderedRows() {
    const big = new Set(bigOnes());
    return [...rows].sort((a, b) => (big.has(b) - big.has(a)) || b.n - a.n);
  }

  function strip() {
    return h("div", { class: "strip", role: "list", "aria-label": "考试范围内各题库文件进度，每段宽度按题量" },
      orderedRows().map((r) => {
        const st = progressState(r);
        const text = `${r.name}：已练 ${r.practiced} / ${r.n} 题${r.practiced ? `，正确率 ${r.accuracy}%` : ""}，${STATE_TEXT[st]}`;
        const seg = h("button", { type: "button", role: "listitem", class: `s ${st}`, style: `flex:${r.n} 1 0`,
          "aria-label": text, onclick: () => focusRow(r.id) },
          h("i", { style: `width:${r.n ? r.practiced / r.n * 100 : 0}%` }));
        const show = () => showTip(seg, r.name, text.slice(r.name.length + 1));
        seg.addEventListener("mouseenter", show);
        seg.addEventListener("focus", show);
        seg.addEventListener("mouseleave", hideTip);
        seg.addEventListener("blur", hideTip);
        return seg;
      }));
  }

  function scale() {
    const big = bigOnes();
    const rest = rows.filter((r) => !big.includes(r));
    const restN = rest.reduce((a, r) => a + r.n, 0);
    return h("div", { class: "strip-scale", "aria-hidden": "true" },
      big.sort((a, b) => b.n - a.n).map((r) => h("span", { style: `flex:${r.n} 1 0` }, `${r.name.replace("-", " ")} · ${r.n} 题`)),
      rest.length ? h("span", { style: `flex:${restN} 1 0` }, `其余 ${rest.length} 个文件 · ${restN} 题`) : null);
  }

  function showTip(el, title, body) {
    mount(tip, h("b", null, title), body);
    tip.classList.add("show");
    const r = el.getBoundingClientRect(), t = tip.getBoundingClientRect();
    tip.style.left = `${Math.min(Math.max(8, r.left + r.width / 2 - t.width / 2), innerWidth - t.width - 8)}px`;
    tip.style.top = `${Math.max(8, r.top - t.height - 10)}px`;
  }

  function hideTip() { tip.classList.remove("show"); }

  function focusRow(id) {
    const row = outlineBody.querySelector(`tr[data-id="${id}"]`);
    if (!row) return;
    const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
    row.scrollIntoView({ behavior: reduce ? "auto" : "smooth", block: "center" });
    row.classList.remove("flash");
    void row.offsetWidth;
    row.classList.add("flash");
  }

  /* ---------- 考试范围文件表 ---------- */
  function outlineCard() {
    let filter = "all";
    const counts = { all: rows.length, todo: rows.filter((r) => r.practiced < r.n).length,
      weak: rows.filter((r) => progressState(r) === "weak").length };
    const seg = h("div", { class: "seg", role: "group", "aria-label": "筛选题库文件" },
      [["all", "全部"], ["todo", "未完成"], ["weak", "薄弱"]].map(([key, label]) =>
        h("button", { type: "button", "aria-pressed": String(key === filter),
          onclick: (e) => { filter = key; seg.querySelectorAll("button").forEach((b) => b.setAttribute("aria-pressed", String(b === e.currentTarget))); draw(); } },
          `${label} ${counts[key]}`)));
    function draw() {
      const list = rows.filter((r) => filter === "all" || (filter === "todo" ? r.practiced < r.n : progressState(r) === "weak"));
      const trs = scope.outsourcing ? list.map(outlineRow) : [];
      const groups = scope.outsourcing ? [] : [["core", "必考"], ["elective", "专业"]];
      for (const [kind, label] of groups) {
        const part = list.filter((r) => r.kind === kind);
        if (!part.length) continue;
        trs.push(h("tr", { class: "grp" }, h("td", { colspan: 6 }, `${label} · ${part.length}`)));
        part.forEach((r) => trs.push(outlineRow(r)));
      }
      mount(outlineBody, trs.length ? trs
        : h("tr", null, h("td", { colspan: 6 }, h("div", { class: "empty" }, h("b", null, "没有符合条件的题库文件"), "换个筛选看看。"))));
    }
    draw();
    return h("section", { class: "card home-outline", "aria-labelledby": "outline-title" },
      h("div", { class: "row-between" }, h("h2", { class: "card-title", id: "outline-title" }, "我的考试范围"), seg),
      h("div", { class: "m-only m-band" }, strip(), scale()),
      h("div", { class: "table-scroll" }, h("table", { class: "otable otable-home" },
        h("thead", null, h("tr", null, h("th", null, "题库文件"), h("th", { class: "hide-s" }, "分类"),
          h("th", { class: "r hide-s" }, "题数"), h("th", { class: "col-prog" }, "进度"),
          h("th", { class: "r hide-s" }, "正确率"), h("th", { class: "r" }, h("span", { class: "sr-only" }, "操作")))),
        outlineBody)));
  }

  function outlineRow(r) {
    const st = progressState(r);
    const pct = r.n ? r.practiced / r.n * 100 : 0;
    const finished = r.practiced >= r.n;
    const go = () => {
      // 文件表联动所选题型、题量与出题范围；若该文件不含所选题型则自动放开为全部题型，避免进入空练习页。
      const matchedTypes = prefs.qtypes.filter((t) => (r.types?.[t] || 0) > 0);
      const qtypes = prefs.qtypes.length && matchedTypes.length ? matchedTypes : [];
      const source = prefs.source === "all" || finished ? "all" : "unpracticed";
      const order = finished && prefs.source === "unpracticed" ? "random" : prefs.order;
      navigate(practicePath({ bankId: data.bank_id, subjectIds: [r.id] },
        { source, order, count: prefs.count, qtypes }));
    };
    return h("tr", { "data-id": r.id },
      h("td", null, r.code ? h("span", { class: "num code" }, r.code) : null, " ", h("span", { class: "nm" }, r.name), " ",
        st === "weak" ? h("span", { class: "tag weak" }, "需加强") : st === "done" ? h("span", { class: "tag done" }, "已掌握") : null),
      h("td", { class: "hide-s" }, h("span", { class: "tag" }, r.category)),
      h("td", { class: "r num hide-s" }, r.n),
      h("td", null, h("div", { class: "prog" }, h("div", { class: `bar ${st}` }, h("i", { style: `width:${pct}%` })),
        h("span", { class: "num" }, `${r.practiced}/${r.n}`),
        scope.outsourcing && r.practiced > 0 && h("small", { class: "scope-accuracy" }, `正确率 ${r.accuracy}%`))),
      h("td", { class: "r num hide-s" }, r.practiced ? `${r.accuracy}%` : "—"),
      h("td", { class: "r" }, h("button", { type: "button", class: "btn btn-ghost btn-sm", onclick: go },
        r.practiced === 0 ? "开始" : finished ? "复习" : "继续")));
  }

  /* ---------- 右侧：概况、快速练习、模拟考试 ---------- */
  function kpiCard() {
    return h("section", { class: "card kpis", "aria-label": "学习概况" }, kpiItems());
  }

  function kpiItems() {
    const max = Math.max(1, ...overview.last7.map((d) => d.count));
    const days = overview.last7.map((d) => d.count).join("、");
    const spark = svg("svg", { class: "chart", viewBox: "0 0 120 28", width: "100%", height: "28", role: "img",
      "aria-label": `近 7 天答题数：${days}` },
    overview.last7.map((d, i) => {
      const hgt = d.count ? Math.max(3, d.count / max * 26) : 2;
      return svg("rect", { x: i * 17.5, y: 28 - hgt, width: 12, height: hgt, rx: 2,
        fill: i === 6 ? "var(--primary)" : "var(--border)" });
    }));
    return [
      kpi("今日已答", overview.today, "题", spark),
      kpi("正确率", overview.accuracy ?? "—", overview.accuracy == null ? "" : "%",
        h("span", { class: "d" }, "按每题最近一次作答")),
      kpi("错题本", overview.wrong_book, "题", h("a", { class: "d", href: "#/wrong" }, "去复习")),
      kpi("连续学习", overview.streak, "天", h("span", { class: "d" }, overview.today ? "今天已打卡" : "今天还没练"))];
  }

  function quickCard() {
    const items = [
      ["wrong", "错题复习", "范围内答错过的题", "ic-warn", "redo", { source: "wrong" }],
      ["protected", "保命题专项", "范围内标为保命题的题", "ic-ok", "shield", { tags: ["protected"] }],
      ["unpracticed", "只练新题", "范围内还没做过的", "ic-primary", "plus", { source: "unpracticed" }],
      ["random", `随机 ${prefs.count} 题`, "从整个范围随机抽", "ic-plain", "shuffle", { order: "random" }],
    ];
    return h("section", { class: "card", "aria-labelledby": "quick-title" },
      h("h2", { class: "card-title", id: "quick-title" }, "快速练习"),
      h("div", { class: "quick" }, items.map(([key, title, sub, ic, glyph, opts]) => {
        const titleEl = h("b", null, title);
        const subEl = h("small", null, sub);
        const cnt = h("span", { class: "cnt" }, key === "random" ? String(prefs.count) : "…");
        quickCounts[key] = { el: cnt, titleEl, subEl, opts };
        const btn = h("button", {
          type: "button",
          onclick: () => navigate(practicePath(scope, {
            ...opts,
            order: key === "random" ? "random" : prefs.order,
            count: prefs.count,
            qtypes: prefs.qtypes,
          })),
        },
          h("span", { class: `ic ${ic}`, "aria-hidden": "true" }, h("span", { class: "icon", "data-icon": glyph })),
          h("span", null, titleEl, subEl), cnt);
        quickCounts[key].btn = btn;
        return btn;
      })));
  }

  async function fillQuickCounts() {
    const reqId = ++quickReqId;
    // 未限定题型时直接复用 /api/catalog 已返回的 quick_counts（0 网络请求）；
    // 限定题型后按轻量化 facets=false 实时更新错题/保命/新题计数。
    if (!prefs.qtypes.length && catalog.quick_counts) {
      for (const key of ["wrong", "protected", "unpracticed"]) {
        const { el, btn } = quickCounts[key];
        const total = catalog.quick_counts[key];
        el.textContent = total;
        btn.disabled = total === 0;
      }
      return;
    }
    for (const key of ["wrong", "protected", "unpracticed"]) {
      quickCounts[key].el.textContent = "…";
    }
    await Promise.all(["wrong", "protected", "unpracticed"].map(async (key) => {
      const { el, btn, opts } = quickCounts[key];
      try {
        const res = await fetchPracticeFilters({
          ...scopeParams(scope),
          facets: false,
          source: opts.source || "all",
          tags: opts.tags || [],
          qtypes: prefs.qtypes,
        });
        if (reqId !== quickReqId) return;
        el.textContent = res.total;
        btn.disabled = res.total === 0;
      } catch {
        if (reqId === quickReqId) el.textContent = "—";
      }
    }));
  }

  function examCard() {
    const exams = overview.recent_exams.filter((e) => e.score != null);
    const body = exams.length ? examChart(exams)
      : h("p", { class: "hint" }, "还没有完成过模拟考试。按考试范围开考一次，看看自己的水平。");
    return h("section", { class: "card", "aria-labelledby": "exam-title" },
      h("div", { class: "row-between" }, h("h2", { class: "card-title", id: "exam-title" }, "最近模拟考试"),
        h("span", { class: "tag" }, "及格线 60")),
      body,
      h("div", { class: "actions" }, h("button", { type: "button", class: "btn btn-outline btn-sm", onclick: () => navigate("/mock") }, "去模拟考试"),
        h("a", { class: "btn btn-ghost btn-sm", href: "#/history" }, "全部考试记录")));
  }

  return () => { tip.remove(); sheet?.close(); };

  function examChart(exams) {
    const top = 18, bot = 126, left = 30, w = 270 / Math.max(exams.length, 4);
    const y = (v) => bot - v / 100 * (bot - top);
    const label = exams.map((e) => `${fmtDateTime(e.submitted_at).slice(5, 10)} ${Math.round(e.score)} 分`).join("，");
    return svg("svg", { class: "chart", viewBox: "0 0 300 150", width: "100%", role: "img", "aria-label": `最近模拟考试成绩：${label}` },
      [0, 60, 100].flatMap((t) => [
        svg("text", { x: 22, y: y(t) + 4, "text-anchor": "end" }, String(t)),
        svg("line", { x1: left, x2: 300, y1: y(t), y2: y(t), stroke: t === 60 ? "var(--warn)" : "var(--border-soft)",
          "stroke-dasharray": t === 60 ? "4 4" : null }),
      ]),
      exams.flatMap((e, i) => {
        const cx = left + w * i + w / 2, v = Math.max(0, Math.min(100, Number(e.score)));
        const last = i === exams.length - 1;
        return [
          svg("rect", { x: cx - 13, y: y(v), width: 26, height: Math.max(1, bot - y(v)), rx: 6,
            fill: last ? "var(--primary)" : "var(--todo)" }),
          svg("text", { class: "val", x: cx, y: y(v) - 6, "text-anchor": "middle" }, String(Math.round(v))),
          svg("text", { x: cx, y: 144, "text-anchor": "middle" }, fmtDateTime(e.submitted_at).slice(5, 10)),
        ];
      }));
  }
}

/* ---------- 工具 ---------- */

function outlineRows(catalog) {
  const external = catalog.profile.outsourcing;
  return scopeSubjects(catalog).map((s) => ({
    id: s.id, code: s.code, name: external?.active ? s.name.replace(`${external.role}-`, "") : s.name,
    category: s.category, kind: s.kind, types: s.types, ...subjectProgress(s.total, s),
  }));
}

function greeting() {
  const hr = new Date().getHours();
  return hr < 6 ? "夜深了" : hr < 12 ? "上午好" : hr < 14 ? "中午好" : hr < 18 ? "下午好" : "晚上好";
}

/** 手机首卡圆环：外圈刻度，内圈按已掌握 / 练习中 / 薄弱分段；pct 为已练百分比 */
function ring(pct, segs) {
  const size = 132, sw = 12, c = size / 2, r = c - sw / 2 - 9, C = 2 * Math.PI * r;
  const total = segs.reduce((a, [, v]) => a + v, 0);
  let off = 0;
  const arcs = segs.map(([color, v]) => {
    const len = total ? C * (pct / 100) * (v / total) : 0;
    const el = svg("circle", { cx: c, cy: c, r, fill: "none", stroke: color, "stroke-width": sw,
      "stroke-dasharray": `${len.toFixed(2)} ${(C - len).toFixed(2)}`, "stroke-dashoffset": (-off).toFixed(2) });
    off += len;
    return el;
  });
  const ticks = Array.from({ length: 60 }, (_, i) => {
    const a = i / 60 * Math.PI * 2, r1 = r + sw / 2 + 3, r2 = r1 + (i % 5 ? 3 : 5.5);
    return svg("line", { x1: (c + r1 * Math.cos(a)).toFixed(1), y1: (c + r1 * Math.sin(a)).toFixed(1),
      x2: (c + r2 * Math.cos(a)).toFixed(1), y2: (c + r2 * Math.sin(a)).toFixed(1), class: "tick" });
  });
  return h("div", { class: "m-ring" },
    svg("svg", { viewBox: `0 0 ${size} ${size}`, "aria-hidden": "true" }, ticks,
      svg("circle", { cx: c, cy: c, r, fill: "none", class: "track", "stroke-width": sw }), arcs),
    h("div", { class: "m-ring-c" }, h("b", { class: "num", "data-count": pct }, pct, h("small", null, "%")), h("span", null, "已练")));
}

/** 「甲 · 乙 · 丙」按分隔符分段，每段不换行（手机窄屏不把一个词拆成两行） */
function nw(text) {
  const parts = text.split(" · ");
  return parts.flatMap((part, i) => [h("span", { class: "nw" }, i < parts.length - 1 ? `${part} ·` : part), i < parts.length - 1 ? " " : null]);
}

function legendItem(color, text, value) {
  return h("li", null, h("i", { style: `background:${color}` }), h("span", null, text), h("b", { class: "num" }, value));
}

function legend(color, text) {
  return h("span", null, h("i", { style: `background:${color}` }), text);
}

function kpi(label, value, unit, extra) {
  return h("div", { class: "kpi" }, h("span", { class: "k" }, label),
    h("span", { class: "v", "data-count": typeof value === "number" ? value : null }, String(value),
      unit ? h("small", null, unit) : null), extra);
}

const SVG_NS = "http://www.w3.org/2000/svg";
function svg(tag, attrs, ...children) {
  const el = document.createElementNS(SVG_NS, tag);
  Object.entries(attrs || {}).forEach(([k, v]) => { if (v != null) el.setAttribute(k, String(v)); });
  children.flat(Infinity).forEach((c) => { if (c != null) el.append(c instanceof Node ? c : String(c)); });
  return el;
}

async function showExamBanner(box, navigate, preloaded) {
  try {
    const ongoing = Array.isArray(preloaded)
      ? preloaded
      : (await listMyExams()).filter((e) => e.status === "in_progress");
    mount(box, ongoing.map((e) => h("div", { class: "alert alert-warning row-between" },
      h("span", null, `你有未交卷的考试「${e.name || e.template_name || e.id}」，截止 ${fmtDateTime(e.deadline_at)}`),
      h("button", { class: "btn btn-primary btn-sm", onclick: () => navigate(`/exam/${e.id}`) }, "继续作答"))));
  } catch {
    // 横幅是辅助信息，失败不打扰主流程
  }
}
