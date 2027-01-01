// 题目笔记：每个用户每题一条纯文本笔记（按 stable_id 识别同一题），出现在练习反馈、看题、交卷回看、搜题结果、收藏和笔记题库里。
// 考试作答中不渲染本组件，避免变相提示。
import { get, put, del } from "../api/http.js";
import { h, mount } from "./dom.js";
import { toastError } from "./toast.js";
import { confirmDialog } from "./dialog.js";

let notes = null; // Promise<Map<stable_id, content>>

/** 每次进入页面时调用一次，重新拉取本人笔记（换账号登录后不会串号） */
export function reloadNotes() {
  notes = get("/api/notes").then((d) => new Map(d.notes.map((n) => [n.stable_id, n.content])));
  notes.catch(() => {});
}

/** 当前笔记数（收藏 / 笔记页切换按钮上的数量） */
export const noteCount = () => notes.then((map) => map.size);

/** 某题的笔记区：无笔记时一个「写笔记」按钮，有笔记时显示内容与编辑 / 删除；onChange(更新时间) 在保存后调用，删除后不带参数 */
export function noteBox(stableId, onChange) {
  const box = h("div", { class: "q-note" });
  if (!notes) reloadNotes();
  notes.then((map) => show(map), () => {});

  function show(map) {
    const text = map.get(stableId);
    if (!text) {
      mount(box, h("button", { type: "button", class: "btn btn-ghost btn-sm", onclick: () => edit(map) }, "写笔记"));
      return;
    }
    mount(
      box,
      h("div", { class: "q-note-head" },
        h("strong", null, "我的笔记"),
        h("button", { type: "button", class: "btn btn-ghost btn-sm", onclick: () => edit(map) }, "编辑"),
        h("button", { type: "button", class: "btn btn-ghost btn-sm", onclick: () => remove(map) }, "删除")),
      h("div", { class: "q-note-text" }, text)
    );
  }

  function edit(map) {
    const input = h("textarea", { class: "input", rows: 3, maxlength: 2000, placeholder: "写下这道题的要点、易错点…", "aria-label": "笔记内容" });
    input.value = map.get(stableId) || "";
    const saveBtn = h("button", { type: "submit", class: "btn btn-primary btn-sm" }, "保存");
    const form = h("form", { class: "q-note-form", onsubmit: async (e) => {
      e.preventDefault();
      const content = input.value.trim();
      if (!content) { input.focus(); return; }
      saveBtn.disabled = true;
      try {
        const saved = await put(`/api/notes/${encodeURIComponent(stableId)}`, { content });
        map.set(stableId, content);
        show(map);
        onChange?.(saved.updated_at);
      } catch (err) { toastError(err); saveBtn.disabled = false; }
    } },
      input,
      h("div", { class: "actions" }, saveBtn,
        h("button", { type: "button", class: "btn btn-ghost btn-sm", onclick: () => show(map) }, "取消")));
    mount(box, form);
    input.focus();
  }

  async function remove(map) {
    if (!(await confirmDialog({ title: "删除笔记", confirmText: "删除", danger: true, message: "确定删除这道题的笔记吗？" }))) return;
    try {
      await del(`/api/notes/${encodeURIComponent(stableId)}`);
      map.delete(stableId);
      show(map);
      onChange?.();
    } catch (err) { toastError(err); }
  }

  return box;
}
