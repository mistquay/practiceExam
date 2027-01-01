// 收藏（#/favorites）和笔记题库（#/notes）共用一页，页内切换。最近的在前，展开看选项、正确答案、解析、依据。
// 收藏：可移出；笔记：直接显示笔记内容，可编辑、删除。两边都能练习、看这些题。
import { get } from "../api/http.js";
import { loadProfile } from "../state/profile.js";
import { h, mount, loading, errorBox, fmtDateTime } from "../components/dom.js";
import { kindOf, normalizeOptions } from "../components/question-card.js";
import { explainNodes } from "../components/question-explain.js";
import { noteBox, noteCount, reloadNotes } from "../components/question-note.js";
import { favoriteButton, favoriteCount, reloadFavorites, removeFavorite } from "../components/favorite.js";
import { savedPracticePath } from "../components/scope.js";
import { askAiButton } from "../components/ai-panel.js";
import { confirmDialog } from "../components/dialog.js";
import { toast, toastError } from "../components/toast.js";
import { normAnswer } from "./practice.js";

export async function render(view, { navigate }) {
  const noted = location.hash.startsWith("#/notes");
  const source = noted ? "noted" : "favorite";
  const context = () => ({ kind: noted ? "note" : "favorite" });
  const tab = (label, path, on) => {
    const num = h("span", { class: "num" });
    return { num, btn: h("button", { type: "button", "aria-pressed": String(on), onclick: () => { if (!on) navigate(path); } }, label, " ", num) };
  };
  const favTab = tab("收藏", "/favorites", !noted);
  const noteTab = tab("笔记", "/notes", noted);
  const tools = h("div", { class: "actions-inline", hidden: true },
    h("button", { type: "button", class: "btn btn-outline btn-sm", onclick: () => navigate(`/study?source=${source}`) }, "看题"),
    h("button", { type: "button", class: "btn btn-primary btn-sm", onclick: async () => {
      try { navigate(savedPracticePath((await loadProfile()).bank_id, source)); } catch (err) { toastError(err); }
    } }, "练习这些题"));
  const body = h("div", null, loading());
  mount(view,
    h("div", { class: "page-head" }, h("h1", null, noted ? "笔记" : "收藏")),
    h("div", { class: "saved-bar" },
      h("div", { class: "seg", role: "group", "aria-label": "收藏和笔记" }, favTab.btn, noteTab.btn), tools),
    body);
  reloadNotes();
  reloadFavorites();
  try {
    const { items } = await get(noted ? "/api/notes/questions" : "/api/favorites");
    await syncCounts();
    mount(body, items.map(card));
    syncEmpty();
  } catch (err) { mount(body, errorBox(err)); }

  async function syncCounts() {
    const [favorites, notes] = await Promise.all([favoriteCount(), noteCount()]);
    favTab.num.textContent = favorites;
    noteTab.num.textContent = notes;
  }

  function syncEmpty() {
    tools.hidden = !body.querySelector(".search-hit");
    if (!tools.hidden) return;
    mount(body, noted
      ? h("div", { class: "empty" }, h("b", null, "还没有写过笔记"), "练习提交后、看题、交卷后的成绩页和搜题里，点题目下方的「写笔记」，写过的题就会出现在这里。")
      : h("div", { class: "empty" }, h("b", null, "还没有收藏题目"), "练习、看题、考试、成绩、错题本和搜题里，点题目旁的星形「收藏」，题目就会出现在这里。"));
  }

  function drop(el) {
    el.remove();
    syncCounts();
    syncEmpty();
  }

  function card(item) {
    const detail = h("div", { class: "saved-detail", id: `saved-${item.stable_id}`, hidden: true });
    const toggle = h("button", { type: "button", class: "btn btn-outline btn-sm", "aria-expanded": "false", "aria-controls": detail.id,
      onclick: () => {
        const open = detail.hidden;
        if (open && !detail.firstChild) mount(detail, detailNodes(item, context), noted ? null : noteBox(item.stable_id, syncCounts));
        detail.hidden = !open;
        toggle.setAttribute("aria-expanded", String(open));
        toggle.textContent = open ? "收起" : "看答案和解析";
      } }, "看答案和解析");
    const timeEl = h("span", { class: "hint nw" });
    const showTime = (at) => { timeEl.textContent = `${noted ? "更新于" : "收藏于"} ${fmtDateTime(at)}`; };
    showTime(item.saved_at);
    const el = h("article", { class: "card search-hit" },
      h("div", { class: "search-meta" },
        h("span", { class: "tag accent" }, item.qtype),
        item.is_protected ? h("span", { class: "tag weak" }, "保命题") : null,
        timeEl,
        noted ? favoriteButton(item.stable_id, syncCounts) : null),
      h("p", { class: "search-stem" }, item.stem),
      noted ? noteBox(item.stable_id, (at) => (at ? showTime(at) : drop(el))) : null,
      detail,
      h("div", { class: "saved-actions" }, toggle, askAiButton(item.stable_id, context),
        noted ? null : h("button", { type: "button", class: "btn btn-ghost btn-sm", onclick: () => remove(item, el) }, "移出")));
    return el;
  }

  async function remove(item, el) {
    if (!(await confirmDialog({ title: "移出收藏", confirmText: "移出", message: "确定把这道题移出收藏吗？笔记和答题记录不受影响。" }))) return;
    try {
      await removeFavorite(item.stable_id);
      reloadFavorites();
      drop(el);
      toast("已移出收藏", "success");
    } catch (err) { toastError(err); }
  }
}

function detailNodes(item, context) {
  const choice = kindOf(item) !== "text";
  const key = choice ? normAnswer(item.answer) : "";
  const options = normalizeOptions(item.options);
  const right = options.filter((o) => key.includes(o.key));
  return [
    choice ? h("ol", { class: "search-opts" }, options.map((o) =>
      h("li", { class: right.includes(o) ? "right" : null }, h("b", null, o.key), h("span", null, o.text)))) : null,
    h("div", { class: "key-line" }, h("strong", null, choice ? "正确答案：" : "参考答案："),
      (kindOf(item) === "judge" ? right.map((o) => o.text).join("、") : key) || item.answer || "（题库未提供）"),
    explainNodes(item, context),
  ];
}
