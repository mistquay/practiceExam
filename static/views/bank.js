// 题库：按分类浏览科目卡片，点开看详情，勾选多个科目组合练习或组卷。原自由筛选收进「高级筛选」。
import { getCatalog } from "../api/catalog.js";
import { fetchPracticeFilters } from "../api/practice.js";
import { getDimension } from "../api/banks.js";
import { loadProfile } from "../state/profile.js";
import { createSubjectDrawer } from "../components/subject-drawer.js";
import { subjectProgress, progressState, STATE_TEXT } from "../components/progress.js";
import { scopeParams, practicePath, mockPath } from "../components/scope.js";
import { renderPracticePicker } from "./practice-picker.js";
import { h, mount, loading, errorBox } from "../components/dom.js";

const PERSONS = [["", "全部"], ["一线人员", "一线"], ["重点人员", "重点"], ["专业管理人员", "专业管理"], ["领导人员", "领导"]];
const TYPE_CLASS = [["单选题", "t-single"], ["多选题", "t-multi"], ["判断题", "t-judge"], ["简答题", "t-short"]];

export async function render(view, { navigate }) {
  mount(view, loading("正在加载题库…"));
  let data, catalog;
  try {
    data = await loadProfile();
    catalog = await getCatalog(data.bank_id);
  } catch (err) { mount(view, errorBox(err)); return; }

  const bankId = data.bank_id;
  const myPerson = data.profile?.person_category || "";
  const mine = new Set(catalog.syllabus_subject_ids || []);
  const state = { cat: "", dom: "", person: "", mine: false, q: "" };
  const selected = new Set();
  const byId = new Map(catalog.subjects.map((s) => [s.id, s]));

  // 题量与进度按「人员版本」统计：选了人员按该人员，否则按我的方向；不在该人员目录里的科目取全部题
  const versionPerson = () => state.person || myPerson;
  function version(s) {
    const p = s.persons.find((x) => x.person_category === versionPerson());
    return subjectProgress(p ? p.count : s.total, p || s);
  }

  const rail = h("nav", { class: "card rail", "aria-label": "科目分类" });
  const cards = h("div", { class: "cards" });
  const metaCount = h("span", { role: "status" });
  const metaVersion = h("span");
  const dockTitle = h("b");
  const dockNames = h("small");
  const dockBtns = [
    h("button", { type: "button", class: "btn btn-ghost btn-sm", onclick: () => { selected.clear(); drawCards(); drawDock(); } }, "清空"),
    h("button", { type: "button", class: "btn btn-outline", onclick: () => navigate(mockPath(selScope())) }, "组卷考试"),
    h("button", { type: "button", class: "btn btn-primary", onclick: () => navigate(practicePath(selScope(), { count: 20 })) }, "开始练习"),
  ];
  const dock = h("div", { class: "dock", role: "region", "aria-label": "已选科目", "aria-hidden": "true" },
    h("div", { class: "sum" }, dockTitle, dockNames), dockBtns);
  const drawer = createSubjectDrawer({
    onStart: (s, opts) => navigate(practicePath({ bankId, subjectIds: [s.id], person: versionPerson() }, opts)),
    onToggleSelect: (s) => { selected.has(s.id) ? selected.delete(s.id) : selected.add(s.id); drawCards(); drawDock(); },
  });
  const search = h("input", { class: "input", type: "search", id: "bank-search", placeholder: "搜科目，如：两票、带电",
    oninput: () => { state.q = search.value.trim(); drawCards(); } });
  const personSeg = h("div", { class: "seg", role: "group", "aria-label": "按人员类别筛选" },
    PERSONS.map(([value, label]) => h("button", { type: "button", "aria-pressed": String(value === state.person),
      onclick: (e) => {
        state.person = value;
        personSeg.querySelectorAll("button").forEach((b) => b.setAttribute("aria-pressed", String(b === e.currentTarget)));
        drawAll();
      } }, label)));
  const mineSwitch = h("input", { type: "checkbox", id: "bank-mine", disabled: !mine.size,
    onchange: () => { state.mine = mineSwitch.checked; drawAll(); } });
  const advanced = h("details", { class: "card disclosure", ontoggle: openAdvanced },
    h("summary", null, "高级筛选：按标签、原始来源文件、题型自由组合"));

  mount(view,
    h("div", { class: "page-head" },
      h("div", null, h("h1", null, "题库"),
        h("p", null, h("span", { class: "num" }, catalog.subjects.length), " 个科目，同一道题出现在多个文件里只算一次")),
      h("div", { class: "row-inline", style: "margin:0" },
        h("label", { class: "search" }, h("span", { class: "sr-only" }, "搜索科目"), h("span", { class: "icon" }), search),
        personSeg,
        h("label", { class: "switch" }, mineSwitch, "只看我的大纲"))),
    h("div", { class: "bank" },
      rail,
      h("section", { "aria-label": "科目列表" },
        h("div", { class: "grid-meta" }, metaCount, metaVersion),
        cards,
        advanced)));
  // 浮层挂到 body：页面容器的入场动画会成为 fixed 元素的定位参照，且不能盖住顶栏
  const overlays = [dock, ...drawer.elements];
  document.body.append(...overlays);
  drawAll();

  /* ---------- 分类栏 ---------- */
  function baseList() {
    return catalog.subjects.filter((s) =>
      (!state.person || s.persons.some((p) => p.person_category === state.person)) && (!state.mine || mine.has(s.id)));
  }

  function drawRail() {
    const base = baseList();
    const btn = (label, n, pressed, cat, dom = "") => h("button", { type: "button", "aria-pressed": String(pressed),
      onclick: () => { state.cat = cat; state.dom = dom; drawAll(); } }, h("span", null, label), h("span", { class: "c" }, n));
    const items = [h("h2", null, "分类"), btn("全部科目", base.length, !state.cat, "")];
    for (const c of catalog.categories) {
      const list = base.filter((s) => s.category === c.name);
      if (!list.length) continue;
      items.push(btn(c.name, list.length, state.cat === c.name && !state.dom, c.name));
      const domains = [...new Set(list.map((s) => s.domain).filter(Boolean))];
      if (state.cat === c.name && domains.length > 1) {
        items.push(h("div", { class: "sub" }, domains
          .map((d) => [d, list.filter((s) => s.domain === d).length]).sort((a, b) => b[1] - a[1])
          .map(([d, n]) => btn(d, n, state.dom === d, c.name, d))));
      }
    }
    mount(rail, items);
  }

  /* ---------- 卡片 ---------- */
  function visible() {
    return baseList()
      .filter((s) => (!state.cat || s.category === state.cat) && (!state.dom || s.domain === state.dom)
        && (!state.q || s.name.includes(state.q)))
      .sort((a, b) => (mine.has(b.id) - mine.has(a.id)) || a.sort_order - b.sort_order || b.total - a.total);
  }

  function drawCards() {
    const list = visible();
    metaCount.textContent = `显示 ${list.length} 个科目`;
    metaVersion.textContent = versionPerson() ? `题量与进度按「${versionPerson()}」版本统计` : "勾选多个科目可组合练习";
    if (!list.length) {
      mount(cards, h("div", { class: "empty", style: "grid-column:1/-1" },
        h("b", null, "没有找到相关科目"), "换个关键词，或切回「全部」人员再试。"));
      return;
    }
    mount(cards, list.map(card));
  }

  function card(s) {
    const v = version(s), st = progressState(v), sel = selected.has(s.id);
    const title = s.domain && s.domain !== s.name
      ? [h("span", { class: "dom" }, s.domain), " ", s.name.slice(s.domain.length + 1)] : s.name;
    const box = h("input", { type: "checkbox", checked: sel, "aria-label": `选择 ${s.name}`,
      onchange: () => { box.checked ? selected.add(s.id) : selected.delete(s.id); el.classList.toggle("sel", box.checked); drawDock(); } });
    const open = h("button", { type: "button", onclick: (e) => drawer.open(s, v,
      { selected: selected.has(s.id), from: e.currentTarget, versionLabel: versionPerson() && v.n !== s.total ? `${versionPerson()}版本` : "" }) }, title);
    const el = h("article", { class: `subject${sel ? " sel" : ""}` },
      h("div", { class: "subject-top" }, h("label", { class: "ck" }, box),
        h("span", { class: "tags" }, mine.has(s.id) ? h("span", { class: "tag accent" }, "我的大纲") : null,
          h("span", { class: "tag" }, s.category))),
      h("h3", null, open),
      h("div", { class: "stats" }, h("span", { class: "num" }, v.n), h("small", null, "道题"),
        s.protected ? h("span", { class: "tag done" }, `保命 ${s.protected}`) : null),
      h("div", { class: "types", "aria-hidden": "true" }, TYPE_CLASS.map(([t, cls]) =>
        s.types[t] ? h("i", { class: cls, style: `flex:${s.types[t]}` }) : null)),
      h("div", { class: "subject-foot" },
        h("span", null, v.practiced ? `${STATE_TEXT[st]} · ${v.practiced}/${v.n}` : "未开始"),
        v.practiced ? h("div", { class: `bar ${st}` }, h("i", { style: `width:${v.practiced / v.n * 100}%` })) : null));
    return el;
  }

  /* ---------- 底部组合条 ---------- */
  function selScope() {
    return { bankId, subjectIds: [...selected], person: versionPerson() };
  }

  let dockRequest = 0;
  async function drawDock() {
    const show = selected.size > 0;
    dock.classList.toggle("show", show);
    dock.setAttribute("aria-hidden", String(!show));
    dockBtns.forEach((b) => { b.tabIndex = show ? 0 : -1; });
    if (!show) return;
    const names = [...selected].map((id) => byId.get(id).name);
    dockTitle.textContent = `已选 ${selected.size} 个科目`;
    dockNames.textContent = names.join("、");
    const id = ++dockRequest;
    try {
      const res = await fetchPracticeFilters(scopeParams(selScope()));
      if (id === dockRequest) dockTitle.textContent = `已选 ${selected.size} 个科目 · ${res.total} 道题`;
    } catch { /* 题数只是提示 */ }
  }

  function drawAll() { drawRail(); drawCards(); drawDock(); }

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

  return () => { drawer.close(); overlays.forEach((el) => el.remove()); };
}
