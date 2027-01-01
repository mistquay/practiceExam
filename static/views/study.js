// 看题模式：直接显示题干、选项、正确答案、解析、依据，不作答、不提交，不写任何练习记录。
// #/study 看当前考试范围，#/study?file=<题库文件 id> 看单个文件，
// #/study?source=favorite 看收藏的题，source=noted 看写过笔记的题；按顺序看全部题，范围和文件分批取题。
import { getCatalog } from "../api/catalog.js";
import { get } from "../api/http.js";
import { fetchStudyPage } from "../api/practice.js";
import { loadProfile, profileLabel, syncProfile } from "../state/profile.js";
import { loadPrefs } from "../state/home-prefs.js";
import { loadStudy, saveStudy } from "../state/study-progress.js";
import { myScope, savedPracticePath, practicePath, scopeParams } from "../components/scope.js";
import { h, mount, loading, errorBox, nw } from "../components/dom.js";
import { renderQuestionCard, kindOf } from "../components/question-card.js";
import { explainNodes } from "../components/question-explain.js";
import { noteBox, reloadNotes } from "../components/question-note.js";
import { reloadFavorites } from "../components/favorite.js";
import { askAiButton, withAsk } from "../components/ai-panel.js";
import { onBack } from "../components/back-close.js";
import { normAnswer } from "./practice.js";
import { revealKey } from "./self-test-review.js";

const PAGE = 50;
const SAVED = {
  favorite: { api: "/api/favorites", back: "/favorites", label: "我收藏的题" },
  noted: { api: "/api/notes/questions", back: "/notes", label: "我写过笔记的题" },
};
const QTYPES = [["单选题", "单选"], ["多选题", "多选"], ["判断题", "判断"], ["简答题", "简答"]];

export async function render(view, { query, navigate }) {
  mount(view, loading("正在取题…"));
  const source = query.get("source");
  const saved = SAVED[source];
  let data, catalog, items;
  try {
    data = await loadProfile();
    catalog = await getCatalog(data.bank_id);
    data = syncProfile(data, catalog.profile);
    // 收藏、笔记题库进来时取一份固定下来，看题途中取消收藏、删改笔记不会让题号错位；按题库顺序排
    if (saved) items = (await get(saved.api)).items.sort((a, b) => a.version_id - b.version_id);
  } catch (err) { mount(view, errorBox(err)); return; }

  const file = query.has("file") ? catalog.subjects.find((s) => String(s.id) === query.get("file")) : null;
  const scope = saved ? { bankId: data.bank_id, saved: source } : file ? { bankId: data.bank_id, subjectIds: [file.id] } : catalog.scope && myScope(data);
  if (!scope) { navigate("/?setup=1"); return; }
  if (saved && !items.length) { navigate(saved.back); return; }
  const types = saved ? Object.fromEntries(QTYPES.map(([t]) => [t, items.filter((q) => q.qtype === t).length])) : (file || catalog.scope).types;
  const all = saved ? items.length : file ? file.total : catalog.scope.question_count;

  reloadNotes();
  reloadFavorites();
  const progress = loadStudy(scope);
  let total = 0;
  let index = 0;
  let turn = 0;
  const pages = new Map(); // 批次 → Promise<题目[]>

  const progressEl = h("div", { class: "progress-text" });
  const navEl = h("div", { class: "question-nav study-nav", role: "navigation", "aria-label": "题号导航" });
  const cardBox = h("div", { class: "study-card" });
  const resumeEl = h("p", { class: "study-resume", hidden: true });
  const prevBtn = h("button", { type: "button", class: "btn btn-outline", onclick: () => go(index - 1) }, "上一题");
  const nextBtn = h("button", { type: "button", class: "btn btn-primary", onclick: () => go(index + 1) }, "下一题");
  const restartBtn = () => h("button", { type: "button", class: "btn btn-ghost btn-sm", onclick: () => go(0) }, "从头开始");
  const jumpInput = h("input", { class: "input", type: "number", min: 1, required: true, inputmode: "numeric", "aria-label": "题号" });
  const jump = h("form", { class: "study-jump", onsubmit: (e) => { e.preventDefault(); jumpInput.blur(); go(Number(jumpInput.value) - 1); jumpInput.value = ""; } },
    h("label", null, "第 ", jumpInput, " 题"), h("button", { type: "submit", class: "btn btn-outline btn-sm" }, "跳转"), restartBtn());
  const chips = h("div", { class: "chips study-types", role: "group", "aria-label": "题型" },
    [["", "全部", all], ...QTYPES.filter(([t]) => types[t]).map(([t, label]) => [t, label, types[t]])].map(([t, label, n]) =>
      h("button", { type: "button", class: "chip", value: t, onclick: () => pick(t) }, label, h("span", { class: "num" }, n))));

  // 手机：题号排成一行横滑，「全部题号」把同一个面板升成底部抽屉（与练习页同一套样式）
  const scrim = h("div", { class: "scrim m-only", onclick: () => toggleSheet(false) });
  const allBtn = h("button", { type: "button", class: "btn btn-ghost m-only m-nav-all", "aria-expanded": "false",
    onclick: () => toggleSheet(true) }, "全部题号");
  const side = h("aside", { class: "card practice-side study-side", "aria-label": "看题进度" },
    h("div", { class: "m-side-head" }, progressEl, allBtn), jump, navEl);
  let release = () => {};
  function toggleSheet(open) {
    if (side.classList.contains("m-open") === open) return;
    side.classList.toggle("m-open", open);
    scrim.classList.toggle("show", open);
    allBtn.setAttribute("aria-expanded", String(open));
    if (open) release = onBack(() => toggleSheet(false));
    else release();
    centerNav();
  }

  mount(view,
    h("div", { class: "page-head" },
      h("h1", null, "看题"),
      h("div", { class: "actions-inline" },
        h("button", { type: "button", class: "btn btn-outline", onclick: toPractice }, "去练习"),
        h("a", { href: saved ? `#${saved.back}` : file ? "#/bank" : "#/", class: "btn btn-ghost" }, "结束看题"))),
    h("div", { class: "study-bar" }, h("b", null, saved ? saved.label : file ? file.name : profileLabel(data)), chips),
    h("div", { class: "practice-layout" },
      h("div", { class: "practice-main" }, resumeEl, cardBox, h("div", { class: "actions m-actionbar study-actions" }, prevBtn, nextBtn)),
      side),
    scrim);
  document.addEventListener("keydown", onKey);
  pick(types[progress.qtype] ? progress.qtype : "");

  /** 换题型：接着这种题型上次看到的位置 */
  function pick(qtype) {
    progress.qtype = qtype;
    pages.clear();
    total = qtype ? types[qtype] : all;
    chips.querySelectorAll(".chip").forEach((b) => b.setAttribute("aria-pressed", String(b.value === qtype)));
    jumpInput.max = total;
    mount(navEl, Array.from({ length: total }, (_, i) =>
      h("button", { type: "button", class: "nav-item", "aria-label": `第 ${i + 1} 题`, onclick: () => go(i) }, String(i + 1))));
    const at = Math.min(progress.at[qtype] || 0, total - 1);
    go(at);
    mount(resumeEl, `接着上次看到的第 ${at + 1} 题`, restartBtn());
    resumeEl.hidden = at === 0;
  }

  async function page(n) {
    if (saved) return items.filter((q) => !progress.qtype || q.qtype === progress.qtype).slice(n * PAGE, (n + 1) * PAGE);
    if (!pages.has(n)) {
      const key = pages.set(n, fetchStudyPage({ ...scopeParams(scope), qtypes: progress.qtype ? [progress.qtype] : [],
        count: PAGE, offset: n * PAGE })).get(n);
      key.catch(() => { if (pages.get(n) === key) pages.delete(n); }); // 取失败的批次下次重取
    }
    return pages.get(n);
  }

  async function go(i) {
    if (i < 0 || i >= total) return;
    toggleSheet(false);
    const old = navEl.children[index];
    old?.classList.remove("current");
    old?.removeAttribute("aria-current");
    index = i;
    navEl.children[i].classList.add("current");
    navEl.children[i].setAttribute("aria-current", "step");
    centerNav();
    mount(progressEl, nw(`第 ${i + 1} / ${total} 题`));
    prevBtn.disabled = i === 0;
    nextBtn.disabled = i === total - 1;
    nextBtn.textContent = i === total - 1 ? "已是最后一题" : "下一题";
    resumeEl.hidden = true;
    progress.at[progress.qtype] = i;
    saveStudy(scope, progress);

    const mine = ++turn;
    const n = Math.floor(i / PAGE);
    const slow = setTimeout(() => mount(cardBox, loading("正在取题…")), 200);
    try {
      const questions = await page(n);
      if (mine !== turn) return;
      mount(cardBox, card(questions[i % PAGE], i));
      if (cardBox.getBoundingClientRect().top < 0) cardBox.scrollIntoView({ behavior: "instant", block: "start" });
      if (i % PAGE >= PAGE - 10 && (n + 1) * PAGE < total) page(n + 1).catch(() => {}); // 快看完这批时先取下一批
    } catch (err) {
      if (mine === turn) mount(cardBox, errorBox(err), h("button", { type: "button", class: "btn btn-outline", onclick: () => go(i) }, "重试"));
    } finally {
      clearTimeout(slow);
    }
  }

  function card(question, i) {
    const el = renderQuestionCard(question, i, { disabled: true, meta: question.specialty_name || question.outline_l2 });
    const text = kindOf(question) === "text";
    const context = () => ({ kind: "study" });
    const key = text ? "" : normAnswer(question.answer);
    if (text) el.querySelector("textarea").remove(); // 不作答，不留空输入框
    mount(el.querySelector(".question-feedback"),
      withAsk(key ? revealKey(el, key) : h("div", { class: "key-line" }, h("strong", null, text ? "参考答案：" : "正确答案：")),
        askAiButton(question.stable_id, context)),
      key ? null : h("div", null, question.answer || "（题库未提供）"), // 简答题答案长，另起一行，不和「问 AI」挤
      explainNodes(question, context),
      noteBox(question.stable_id));
    return el;
  }

  // 当前题号居中：手机横滑一行、抽屉和电脑的题号区各自滚动
  function centerNav() {
    const cur = navEl.children[index];
    for (const box of [navEl, side]) {
      const b = box.getBoundingClientRect(), c = cur.getBoundingClientRect();
      box.scrollBy({ left: c.left + c.width / 2 - b.left - b.width / 2, top: c.top + c.height / 2 - b.top - b.height / 2, behavior: "instant" });
    }
  }

  /** 用现有练习流程练同一范围，题量、顺序等按学习台的练习设置 */
  function toPractice() {
    const qtypes = progress.qtype ? [progress.qtype] : [];
    if (saved) { navigate(savedPracticePath(data.bank_id, source, qtypes)); return; }
    const prefs = loadPrefs();
    const { practiced } = file || catalog.scope;
    navigate(practicePath(scope, { source: practiced >= all ? "all" : prefs.source, order: prefs.order, count: prefs.count, qtypes }));
  }

  function onKey(e) {
    if (e.altKey || e.ctrlKey || e.metaKey || e.isComposing) return;
    if (e.target.closest?.("input, textarea, .ai-panel, [role=dialog]")) return;
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    go(index + (e.key === "ArrowRight" ? 1 : -1));
  }

  return () => { turn++; toggleSheet(false); document.removeEventListener("keydown", onKey); };
}
