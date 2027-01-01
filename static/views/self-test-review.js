import { get, post } from "../api/http.js";
import { h, mount, loading, errorBox } from "../components/dom.js";
import { toastError } from "../components/toast.js";

// 客观题判分后：正确选项标绿、选错的选项标红，返回正确选项的显示文字（判断题为「正确 / 错误」）
export function paintKey(card, key) {
  const picked = [];
  card.querySelectorAll(".q-option").forEach((opt) => {
    const input = opt.querySelector("input");
    if (key.includes(input.value)) {
      opt.classList.add("is-key");
      picked.push(card.dataset.kind === "judge" ? opt.querySelector(".q-option-text").textContent : input.value);
    } else if (input.checked) opt.classList.add("is-miss");
  });
  return picked;
}

// 交卷后答错的客观题：标注选项，返回「正确答案：X」行
export function revealKey(card, key) {
  const picked = paintKey(card, key);
  return h("div", { class: "key-line" }, h("strong", null, "正确答案："), picked.join("、") || key);
}

// 渲染简答自评区，并返回客观题 Map(stable_id → { answer, why })，供成绩页标注错题、显示原因说明
export async function renderSelfReview(box, attemptId, onRated) {
  mount(box, loading("正在读取交卷后的参考答案…"));
  try {
    const data = await get(`/api/self-tests/${encodeURIComponent(attemptId)}/review`);
    const keys = new Map(data.objective.map((q) => [q.stable_id, q]));
    if (!data.items.length) { mount(box); box.hidden = true; return keys; }
    mount(box, h("h2", { class: "card-title" }, "简答题评分"),
      h("p", { class: "hint" }, "对照答案评分，确认后不能修改。"),
      data.items.map(q => {
        const score = h("input", { type: "number", class: "input", min: 0, max: q.max_score, step: "0.01", required: true, placeholder: `0~${q.max_score}` });
        const confirm = h("button", { type: "submit", class: "btn btn-primary" }, "确认本题自评分");
        const form = h("form", { class: "form self-review-form", onsubmit: async event => {
          event.preventDefault();
          if (!form.reportValidity() || confirm.disabled) return;
          confirm.disabled = true;
          try {
            await post(`/api/self-tests/${encodeURIComponent(attemptId)}/self-rating`, { stable_id: q.stable_id, score: Number(score.value) });
            await onRated();
          } catch (err) { toastError(err); confirm.disabled = false; }
        } }, h("label", { class: "field" }, h("span", null, `第 ${q.seq} 题自评分（满分 ${q.max_score} 分）`), score), confirm);
        return h("section", { class: "question-card" }, h("h3", null, `第 ${q.seq} 题 · ${q.stem}`),
          h("p", { class: "question-analysis" }, `自己的答案：${q.own_answer || "（空白未答）"}`),
          h("p", { class: "question-analysis" }, `参考答案：${q.reference_answer}`),
          q.pending ? form : h("p", null, `得分 ${q.earned} / ${q.max_score}`));
      }));
    return keys;
  } catch (err) { mount(box, errorBox(err)); return new Map(); }
}
