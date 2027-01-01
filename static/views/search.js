// 搜题：按题干、选项或答案关键词查题目出处（所属题库 + 原始题库文件 / 工作表 / 行号）
import { searchQuestions } from "../api/catalog.js";
import { h, mount, errorBox } from "../components/dom.js";
import { noteBox, reloadNotes } from "../components/question-note.js";
import { favoriteButton, reloadFavorites } from "../components/favorite.js";
import { askAiButton } from "../components/ai-panel.js";
import { whyNode } from "../components/question-explain.js";

const PAGE = 20;

export async function render(view, { query }) {
  let offset = 0;
  let request = 0;
  let timer = null;
  const body = h("div");
  const pager = h("div", { class: "actions" });
  const input = h("input", { class: "input", type: "search", id: "question-search", value: query.get("q") || "",
    placeholder: "输入题干、选项或答案里的关键词", autocomplete: "off", enterkeyhint: "search",
    oninput: () => { clearTimeout(timer); timer = setTimeout(() => { offset = 0; load(); }, 300); } });

  mount(view,
    h("div", { class: "page-head" },
      h("div", null, h("h1", null, "搜题"), h("p", null, "按题干、选项或答案查找题目出处，多个关键词用空格分开。")),
      h("form", { class: "search-form", onsubmit: (e) => { e.preventDefault(); clearTimeout(timer); offset = 0; load(); } },
        h("label", { class: "search" }, h("span", { class: "sr-only" }, "搜索题目"), h("span", { class: "icon" }), input))),
    body, pager);
  reloadNotes();
  reloadFavorites();
  load();

  async function load() {
    const q = input.value.trim();
    const id = ++request;
    keepInUrl(q);
    mount(pager);
    if (!q) { mount(body, h("div", { class: "empty" }, h("b", null, "输入关键词开始搜索"), "例如：验电、两票、安全距离")); return; }
    try {
      const data = await searchQuestions({ q, limit: PAGE, offset });
      if (id !== request) return;
      const words = q.split(/\s+/);
      mount(body, data.items.length
        ? [h("p", { class: "hint" }, `共找到 ${data.total} 道题`), data.items.map((item) => card(item, words))]
        : h("div", { class: "empty" }, h("b", null, "没有找到相关题目"), "换个关键词或减少关键词再试。"));
      if (data.total > PAGE) {
        mount(pager,
          h("button", { class: "btn btn-outline btn-sm", disabled: offset === 0, onclick: () => turn(-PAGE) }, "上一页"),
          h("span", { class: "hint" }, `第 ${offset / PAGE + 1} / ${Math.ceil(data.total / PAGE)} 页`),
          h("button", { class: "btn btn-outline btn-sm", disabled: offset + PAGE >= data.total, onclick: () => turn(PAGE) }, "下一页"));
      }
    } catch (err) {
      if (id === request) mount(body, errorBox(err));
    }
  }

  function turn(delta) {
    offset = Math.max(0, offset + delta);
    load().then(() => view.scrollIntoView({ block: "start" }));
  }

  // 关键词写进地址栏，刷新或返回时保留；replaceState 不触发路由重渲染
  function keepInUrl(q) {
    history.replaceState(null, "", `#/search${q ? `?q=${encodeURIComponent(q)}` : ""}`);
  }

  return () => clearTimeout(timer);
}

function card(item, words) {
  const options = Object.entries(item.options);
  const choice = options.length > 0;
  return h("article", { class: "card search-hit" },
    h("div", { class: "search-meta" },
      h("span", { class: "tag accent" }, item.qtype),
      item.is_protected ? h("span", { class: "tag weak" }, "保命题") : null,
      h("span", { class: "tag" }, item.bank_name),
      [item.outline_l1, item.outline_l2].filter(Boolean).length
        ? h("span", { class: "hint" }, [item.outline_l1, item.outline_l2].filter(Boolean).join(" / ")) : null,
      favoriteButton(item.stable_id)),
    h("p", { class: "search-stem" }, mark(item.stem, words)),
    choice ? h("ol", { class: "search-opts" }, options.map(([key, text]) =>
      h("li", { class: item.answer.includes(key) ? "right" : null }, h("b", null, key), h("span", null, mark(text, words))))) : null,
    h("p", { class: "search-answer" }, h("b", null, "正确答案："),
      choice ? item.answer : mark(item.answer, words)),
    whyNode(item, item.why, () => ({ kind: "search" })),
    h("div", { class: "search-src" }, h("b", null, "出处"),
      h("ul", null, item.sources.map((s) => h("li", null,
        s.dir ? h("span", { class: "hint" }, `${s.dir} / `) : null,
        h("span", { class: "nm" }, s.file),
        [s.sheet && `工作表「${s.sheet}」`, s.seq && `题号 ${s.seq}`, s.row && `第 ${s.row} 行`].filter(Boolean)
          .map((t) => h("span", { class: "hint" }, ` · ${t}`)))))),
    h("div", { class: "search-ai" }, askAiButton(item.stable_id, () => ({ kind: "search" }))),
    noteBox(item.stable_id));
}

/** 关键词高亮：按大小写不敏感切分成文本节点 + <mark>，不拼 innerHTML */
function mark(text, words) {
  const lower = text.toLowerCase();
  const keys = words.map((w) => w.toLowerCase());
  const parts = [];
  let i = 0;
  while (i < text.length) {
    let at = -1, len = 0;
    for (const k of keys) {
      const p = lower.indexOf(k, i);
      if (p !== -1 && (at === -1 || p < at || (p === at && k.length > len))) { at = p; len = k.length; }
    }
    if (at === -1) { parts.push(text.slice(i)); break; }
    if (at > i) parts.push(text.slice(i, at));
    parts.push(h("mark", null, text.slice(at, at + len)));
    i = at + len;
  }
  return parts;
}
