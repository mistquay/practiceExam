// 题库：以题库文件为主层级。「我的考试范围」按必考 / 专业分组，「其他题库文件」标注不在范围；
// 点文件名看详情，勾选多个文件组合练习或组卷。原自由筛选收进「高级筛选」。
import { getCatalog } from "../api/catalog.js";
import { fetchPracticeFilters } from "../api/practice.js";
import { getDimension } from "../api/banks.js";
import { loadProfile, cachedProfile, profileLabel, specialtyName, syncProfile } from "../state/profile.js";
import { getUser } from "../state/session.js";
import { peekCache } from "../state/cache.js";
import { createSubjectDrawer } from "../components/subject-drawer.js";
import { subjectProgress, progressState, STATE_TEXT } from "../components/progress.js";
import { scopeParams, myScope, practicePath, mockPath, scopeSubjects } from "../components/scope.js";
import { renderPracticePicker } from "./practice-picker.js";
import { h, mount, loading, errorBox } from "../components/dom.js";
import { backCloseDetails } from "../components/back-close.js";

const CATEGORY_ORDER = [
  "外包·隐患题库（各专业必看）", "外包·工作负责人", "外包·一般人员", "外包·监理人员",
  "外包·勘查设计", "外包·特种设备驾驶员", "外包·巡检",
  "方针与法规", "公司制度", "年度部署", "事故警示", "专业安规",
];

export async function render(view, { navigate }) {
  const warm = cachedProfile();
  if (!(warm && peekCache(`catalog:${warm.bank_id}`, 15000))) mount(view, loading("正在加载题库…"));
  let data, catalog;
  try {
    data = await loadProfile();
    catalog = await getCatalog(data.bank_id);
    data = syncProfile(data, catalog.profile);
  } catch (err) { mount(view, errorBox(err)); return; }

  const bankId = data.bank_id;
  const scope = catalog.scope ? myScope(data) : null;
  const mine = scopeSubjects(catalog);
  const other = catalog.subjects.filter((s) => !s.in_scope);
  const state = { tab: scope ? "mine" : "other", q: "", cat: "" }; // cat：手机分类胶囊（电脑上始终为空，不筛）
  const byId = new Map(catalog.subjects.map((s) => [s.id, s]));
  const selectionKey = `bank-selected:${getUser().id}:${bankId}`;
  const selected = new Set();
  try {
    const saved = JSON.parse(localStorage.getItem(selectionKey) || "[]");
    for (const id of saved) if (byId.has(id)) selected.add(id);
  } catch { /* 无存储时仍可选题 */ }

  const tbody = h("tbody");
  const dockTitle = h("b");
  const dockNames = h("small");
  const dockBtns = [
    h("button", { type: "button", class: "btn btn-ghost btn-sm", onclick: () => { selected.clear(); drawRows(); drawDock(); } }, "清空"),
    h("button", { type: "button", class: "btn btn-outline", onclick: startMock }, "按所选组卷"),
    h("button", { type: "button", class: "btn btn-primary", onclick: () => navigate(practicePath(selScope(), { count: 20 })) }, "组合练习"),
  ];
  const dock = h("div", { class: "dock", role: "region", "aria-label": "已选题库文件", "aria-hidden": "true" },
    h("div", { class: "sum" }, dockTitle, dockNames), dockBtns);
  const drawer = createSubjectDrawer({
    onStart: (s, opts) => navigate(practicePath({ bankId, subjectIds: [s.id] }, opts)),
    onStudy: (s) => navigate(`/study?file=${s.id}`),
    onToggleSelect: (s) => { selected.has(s.id) ? selected.delete(s.id) : selected.add(s.id); drawRows(); drawDock(); },
  });
  let searchTimer = null;
  const search = h("input", { class: "input", type: "search", id: "bank-search", placeholder: "搜文件名或编号，如：两票、30-4",
    oninput: () => {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => { state.q = search.value.trim(); drawRows(); }, 80);
    } });
  const tabs = h("div", { class: "seg", role: "group", "aria-label": "题库文件范围" },
    [["mine", `我的考试范围 ${mine.length}`], ["other", `其他题库文件 ${other.length}`]].map(([key, label]) =>
      h("button", { type: "button", "aria-pressed": String(key === state.tab), disabled: key === "mine" && !scope,
        onclick: (e) => {
          state.tab = key;
          tabs.querySelectorAll("button").forEach((b) => b.setAttribute("aria-pressed", String(b === e.currentTarget)));
          state.cat = "";
          drawCats();
          drawRows();
        } }, label)));
  const advanced = backCloseDetails(h("details", { class: "card disclosure", ontoggle: openAdvanced },
    h("summary", null, "高级筛选：按标签、原始来源文件、题型自由组合")));
  // 手机：分类横滑胶囊（快速筛「其他题库文件」），搜索框下方的搜题目入口
  const cats = h("div", { class: "chips m-only m-cats", role: "group", "aria-label": "按分类筛选" });

  mount(view,
    h("div", { class: "page-head" },
      h("div", null, h("h1", null, "题库"), scopeLine()),
      h("div", { class: "row-inline", style: "margin:0" },
        h("label", { class: "search" }, h("span", { class: "sr-only" }, "搜索题库文件"), h("span", { class: "icon" }), search),
        h("a", { class: "m-only m-search-link", href: "#/search" },
          h("span", { class: "icon", "data-icon": "search", "aria-hidden": "true" }), "按题干、选项或答案搜题目"),
        tabs,
        cats)),
    h("section", { class: "card bank-list", "aria-label": "题库文件列表" },
      h("div", { class: "table-scroll" }, h("table", { class: "otable" },
        h("thead", null, h("tr", null, h("th", null, h("span", { class: "sr-only" }, "选择")), h("th", null, "编号"),
          h("th", null, "题库文件"), h("th", { class: "hide-s" }, "分类"), h("th", { class: "r" }, "题数"),
          h("th", { class: "col-prog" }, "进度"), h("th", { class: "r" }, h("span", { class: "sr-only" }, "操作")))),
        tbody))),
    advanced);
  // 浮层挂到 body：页面容器的入场动画会成为 fixed 元素的定位参照，且不能盖住顶栏
  const overlays = [dock, ...drawer.elements];
  document.body.append(...overlays);
  let dockRequest = 0;
  let dockTimer = null;
  drawCats();
  drawRows();
  drawDock();

  function drawCats() {
    const pool = state.tab === "mine" ? mine : other;
    const present = [...new Set(pool.map((s) => s.category))];
    const order = state.tab === "mine" ? present : CATEGORY_ORDER.filter((c) => present.includes(c));
    const chip = (value, label, n) => h("button", { type: "button", class: "chip", "aria-pressed": String(state.cat === value),
      onclick: () => { state.cat = value; drawCats(); drawRows(); } }, label, h("span", { class: "num" }, String(n)));
    mount(cats, order.length > 1
      ? [chip("", "全部", pool.length), ...order.map((c) => chip(c, c.replace(/（.*?）/, ""), pool.filter((s) => s.category === c).length))]
      : []);
  }

  function scopeLine() {
    if (!scope) {
      return h("p", { class: "bank-scope" }, "还没有设置考试范围。",
        h("button", { type: "button", class: "btn btn-ghost btn-sm", onclick: () => navigate("/?setup=1") }, "设置考试范围"));
    }
    return h("p", { class: "bank-scope" }, h("b", null, profileLabel(data)), h("span", { class: "m-hide" }, " · "),
      h("span", { class: "nw" }, h("span", { class: "num" }, catalog.scope.file_count), " 个文件"), " · ",
      h("span", { class: "nw" }, h("span", { class: "num" }, catalog.scope.question_count), " 题"), " · ",
      h("span", { class: "nw" }, "已练 ", h("span", { class: "num" }, `${catalog.scope.practiced}/${catalog.scope.question_count}`)), " ",
      h("button", { type: "button", class: "btn btn-ghost btn-sm", onclick: () => navigate("/?setup=1") }, "修改范围"));
  }

  /* ---------- 文件列表 ---------- */
  function match(s) {
    return (!state.cat || s.category === state.cat) && (!state.q || s.name.includes(state.q) || (s.code || "").startsWith(state.q));
  }

  function groups() {
    if (state.tab === "mine") {
      if (scope.outsourcing) return [[`外包·${data.profile.outsourcing.role}`, mine]];
      const p = data.profile;
      const name = specialtyName(data, p.person_category, p.specialty_code);
      return [
        [`必考 · ${p.person_category}题库`, mine.filter((s) => s.kind === "core")],
        [`专业 · ${name || "所选专业"}`, mine.filter((s) => s.kind === "elective")],
      ];
    }
    return CATEGORY_ORDER.map((c) => [`${c} · 不在你的考试范围`, other.filter((s) => s.category === c)]);
  }

  function drawRows() {
    const trs = [];
    for (const [label, all] of groups()) {
      const list = all.filter(match);
      if (!list.length) continue;
      const external = state.tab === "mine" && scope.outsourcing;
      const n = external ? catalog.scope.question_count : list.reduce((a, s) => a + s.total, 0);
      const count = external && (state.q || state.cat) ? "" : `，${n} 题`;
      trs.push(h("tr", { class: "grp" }, h("td", { colspan: 7 }, `${label}（${list.length} 个文件${count}）`)));
      list.forEach((s) => trs.push(row(s)));
    }
    if (state.tab === "mine" && !state.q && !state.cat) trs.push(...protectedRows());
    mount(tbody, trs.length ? trs
      : h("tr", null, h("td", { colspan: 7 }, h("div", { class: "empty" }, h("b", null, "没有找到相关题库文件"), "换个关键词再试。"))));
  }

  function row(s) {
    const v = subjectProgress(s.total, s), st = progressState(v);
    const box = h("input", { type: "checkbox", checked: selected.has(s.id), "aria-label": `选择 ${s.name}`,
      onchange: () => { box.checked ? selected.add(s.id) : selected.delete(s.id); drawDock(); } });
    const open = h("button", { type: "button", class: "nm link", onclick: (e) => drawer.open(s, v,
      { selected: selected.has(s.id), from: e.currentTarget }) }, s.name);
    const go = () => navigate(practicePath({ bankId, subjectIds: [s.id] },
      v.practiced >= v.n ? { source: "all", order: "random", count: 20 } : { source: "unpracticed", count: 20 }));
    // 单元格类名供窄屏排成两行卡片（见 style.css「题库表窄屏」）；没有编号就留空，不放「—」占位
    return h("tr", null,
      h("td", { class: "c-ck" }, h("label", { class: "ck" }, box)),
      h("td", { class: "num code c-code" }, s.code || ""),
      h("td", { class: "c-name" }, open,
        v.practiced ? h("span", { class: `tag m-only m-state ${st}` }, STATE_TEXT[st]) : null,
        s.outlines.length ? h("small", { class: "sub", onclick: (e) => e.currentTarget.classList.toggle("open") }, "含：",
          s.outlines.slice(0, 3).map(([o, n]) => `${o} ${n}`).join(" · "),
          s.outlines.length > 3 ? ` 等\u00a0${s.outlines.length}\u00a0项` : "") : null),
      h("td", { class: "hide-s" }, h("span", { class: "tag" }, s.domain && s.category === "专业安规" ? s.domain : s.category)),
      h("td", { class: "r num c-cnt" }, h("span", { class: "n" }, s.total), s.protected ? h("small", { class: "sub" }, `保命 ${s.protected}`) : null),
      h("td", { class: "c-prog" }, h("div", { class: "prog" }, h("div", { class: `bar ${st}` }, h("i", { style: `width:${v.n ? v.practiced / v.n * 100 : 0}%` })),
        h("span", { class: "num" }, v.practiced ? [h("span", { class: "m-hide" }, `${STATE_TEXT[st]} `), `${v.practiced}/${v.n}`] : "未开始"))),
      h("td", { class: "r c-act" },
        h("button", { type: "button", class: "btn btn-ghost btn-sm btn-line", title: "直接看题目、答案和解析", onclick: () => navigate(`/study?file=${s.id}`) }, "看题"),
        h("button", { type: "button", class: "btn btn-ghost btn-sm btn-row", onclick: go },
        v.practiced === 0 ? "练习" : v.practiced >= v.n ? "复习" : "继续")));
  }

  function protectedRows() {
    const pre = catalog.quick_counts ? catalog.quick_counts.protected : null;
    const cnt = h("span", { class: "num" }, pre != null ? String(pre) : "…");
    const btn = h("button", { type: "button", class: "btn btn-ghost btn-sm btn-row", disabled: pre == null ? true : pre === 0,
      onclick: () => navigate(practicePath(scope, { tags: ["protected"], order: "random", count: 20 })) }, "只练保命题");
    if (pre == null) {
      fetchPracticeFilters({ ...scopeParams(scope), facets: false, tags: ["protected"] })
        .then((res) => { cnt.textContent = res.total; btn.disabled = res.total === 0; })
        .catch(() => { cnt.textContent = "—"; });
    }
    return [
      h("tr", { class: "grp" }, h("td", { colspan: 7 }, "专项（不另计题量）")),
      h("tr", { class: "special" }, h("td", null), h("td", null), h("td", { colspan: 3 }, h("span", { class: "nm" }, "保命题"), " · 本范围内 ", cnt, "\u00a0题"),
        h("td", null), h("td", { class: "r" }, btn)),
    ];
  }

  /* ---------- 底部组合条 ---------- */
  function selScope() {
    return { bankId, subjectIds: [...selected] };
  }

  function startMock() {
    const scope = selScope();
    let path = mockPath(scope);
    if (scope.subjectIds.length && scope.subjectIds.every((id) => byId.get(id).category.startsWith("外包·"))) {
      path += path.includes("?") ? "&lifesaver=0" : "?lifesaver=0";
    }
    navigate(path);
  }

  function drawDock() {
    try { localStorage.setItem(selectionKey, JSON.stringify([...selected])); } catch { /* 存储不可用 */ }
    const show = selected.size > 0;
    dock.classList.toggle("show", show);
    dock.setAttribute("aria-hidden", String(!show));
    dockBtns.forEach((b) => { b.tabIndex = show ? 0 : -1; });
    if (!show) return;
    dockTitle.textContent = `已选 ${selected.size} 个文件`;
    dockNames.textContent = [...selected].map((id) => byId.get(id).name).join("、");
    clearTimeout(dockTimer);
    const id = ++dockRequest;
    dockTimer = setTimeout(async () => {
      try {
        const res = await fetchPracticeFilters({ ...scopeParams(selScope()), facets: false });
        if (id === dockRequest) dockTitle.textContent = `已选 ${selected.size} 个文件 · ${res.total} 道题`;
      } catch { /* 题数只是提示 */ }
    }, 120);
  }

  /* ---------- 高级筛选（原自由选题） ---------- */
  let advancedLoaded = false;
  async function openAdvanced() {
    if (!advanced.open || advancedLoaded) return;
    advancedLoaded = true;
    const box = h("div");
    advanced.append(box);
    mount(box, loading());
    try { renderPracticePicker(box, { bankId: String(bankId), dim: await getDimension(bankId), navigate }); }
    catch (err) { mount(box, errorBox(err)); advancedLoaded = false; }
  }

  return () => { clearTimeout(searchTimer); clearTimeout(dockTimer); drawer.close(); overlays.forEach((el) => el.remove()); };
}
