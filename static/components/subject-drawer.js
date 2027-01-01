// 题库文件详情抽屉：是否在考试范围、题型分布、我的进度与练习设置。Esc / 遮罩关闭，焦点在抽屉内循环，关闭后归还。
import { h, mount } from "./dom.js";
import { STATE_TEXT, progressState } from "./progress.js";
import { onBack } from "./back-close.js";

const TYPES = [["单选题", "单选", "t-single"], ["多选题", "多选", "t-multi"], ["判断题", "判断", "t-judge"], ["简答题", "简答", "t-short"]];
const MODES = [["sequence", "all", "顺序"], ["random", "all", "随机"], ["sequence", "unpracticed", "只练新题"], ["random", "wrong", "只练错题"]];

export function createSubjectDrawer({ onStart, onStudy, onToggleSelect }) {
  const scrim = h("div", { class: "scrim" });
  const title = h("h2", { id: "drawer-title" });
  const meta = h("span", { class: "hint" });
  const persons = h("div", { class: "chips" });
  const body = h("div", { class: "dr-body" });
  const toggleBtn = h("button", { type: "button", class: "btn btn-outline" });
  const studyBtn = h("button", { type: "button", class: "btn btn-outline", onclick: () => onStudy(current) }, "看题");
  const startBtn = h("button", { type: "button", class: "btn btn-primary" }, "开始练习");
  const closeBtn = h("button", { type: "button", class: "icon-btn", "aria-label": "关闭" }, h("span", { class: "icon", "data-icon": "close" }));
  const el = h("aside", { class: "drawer", role: "dialog", "aria-modal": "true", "aria-labelledby": "drawer-title", "aria-hidden": "true" },
    h("div", { class: "dr-head" },
      h("div", { class: "row-between" }, h("div", { style: "display:grid;gap:4px;min-width:0" }, meta, title), closeBtn),
      persons),
    body,
    h("div", { class: "dr-foot" }, toggleBtn, studyBtn, startBtn));
  let lastFocus = null, current = null, release = () => {};

  closeBtn.addEventListener("click", close);
  scrim.addEventListener("click", close);
  el.addEventListener("keydown", (e) => {
    if (e.key === "Escape") { e.preventDefault(); close(); return; }
    if (e.key !== "Tab") return;
    const f = [...el.querySelectorAll("button:not([disabled])")];
    if (!f.length) return;
    if (e.shiftKey && document.activeElement === f[0]) { e.preventDefault(); f[f.length - 1].focus(); }
    else if (!e.shiftKey && document.activeElement === f[f.length - 1]) { e.preventDefault(); f[0].focus(); }
  });

  /** s: 目录中的题库文件；v: { n, practiced, correct, accuracy }；selected: 是否已在组合中 */
  function open(s, v, { selected, from }) {
    current = s;
    lastFocus = from || document.activeElement;
    meta.textContent = [s.code && `编号 ${s.code}`, s.category, s.domain].filter(Boolean).join(" · ");
    title.textContent = s.name;
    mount(persons, s.in_scope
      ? h("span", { class: "tag accent" }, "在我的考试范围", s.kind && (s.kind === "elective" ? " · 专业" : " · 必考"))
      : h("span", { class: "tag" }, "不在我的考试范围"));
    const max = Math.max(1, ...TYPES.map(([t]) => s.types[t] || 0));
    let mode = 0, count = 20;
    const qtypes = new Set(TYPES.map(([t]) => t).filter((t) => s.types[t]));
    const st = progressState(v);
    const segBtns = MODES.map(([, , label], i) => h("button", { type: "button", "aria-pressed": String(i === mode),
      onclick: () => { mode = i; segBtns.forEach((b, j) => b.setAttribute("aria-pressed", String(j === i))); } }, label));
    const counts = [10, 20, 50, 200].map((n) => h("button", { type: "button", class: "chip", "aria-pressed": String(n === count),
      onclick: (e) => { count = n; counts.forEach((b) => b.setAttribute("aria-pressed", String(b === e.currentTarget))); } },
    n === 200 ? "全部（最多 200）" : `${n} 题`));
    mount(body,
      s.outlines.length ? h("div", null, h("h3", null, "包含"), h("ul", { class: "outline-list" },
        s.outlines.map(([o, n]) => h("li", null, o, h("span", { class: "num" }, `${n} 题`))))) : null,
      h("div", null, h("h3", null, `题型分布 · ${v.n} 题`),
        h("div", { class: "tbars" }, TYPES.map(([t, label, cls]) => h("div", null, h("span", null, label),
          h("span", { class: "track" }, h("i", { class: cls, style: `width:${(s.types[t] || 0) / max * 100}%` })),
          h("span", { class: "num" }, s.types[t] || 0))))),
      h("div", null, h("h3", null, "我的进度"),
        v.practiced
          ? h("div", { class: "prog" }, h("div", { class: `bar ${st}`, style: "height:8px" }, h("i", { style: `width:${v.practiced / v.n * 100}%` })),
            h("span", { class: "num" }, `${v.practiced}/${v.n} · 正确率 ${v.accuracy}% · ${STATE_TEXT[st]}`))
          : h("p", { class: "hint", style: "margin:0" }, "还没有练过这个文件。")),
      h("div", null, h("h3", null, "练习方式"), h("div", { class: "seg", role: "group", "aria-label": "练习方式" }, segBtns)),
      h("div", null, h("h3", null, "题型"), h("div", { class: "chips", role: "group", "aria-label": "题型" },
        TYPES.filter(([t]) => s.types[t]).map(([t, label]) => h("button", { type: "button", class: "chip", "aria-pressed": "true",
          onclick: (e) => {
            if (qtypes.has(t) && qtypes.size === 1) return; // 至少保留一种题型
            qtypes.has(t) ? qtypes.delete(t) : qtypes.add(t);
            e.currentTarget.setAttribute("aria-pressed", String(qtypes.has(t)));
          } }, label, h("span", { class: "num" }, s.types[t])))) ),
      h("div", null, h("h3", null, "题量"), h("div", { class: "chips", role: "group", "aria-label": "题量" }, counts)));
    toggleBtn.textContent = selected ? "移出组合" : "加入组合";
    toggleBtn.onclick = () => { onToggleSelect(current); close(); };
    startBtn.onclick = () => {
      const [order, source] = MODES[mode];
      onStart(current, { order, source, count, qtypes: qtypes.size === Object.values(s.types).filter(Boolean).length ? [] : [...qtypes] });
    };
    el.classList.add("show");
    scrim.classList.add("show");
    el.setAttribute("aria-hidden", "false");
    release = onBack(close);
    closeBtn.focus();
  }

  function close() {
    if (!el.classList.contains("show")) return;
    el.classList.remove("show");
    scrim.classList.remove("show");
    el.setAttribute("aria-hidden", "true");
    release();
    if (lastFocus?.isConnected) lastFocus.focus();
  }

  return { elements: [scrim, el], open, close };
}
