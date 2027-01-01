// 参考答案后面的说明：为什么不能选（各页共用）、对照原文、解析、依据（看题、收藏共用）；没有的就不显示。
import { h } from "./dom.js";
import { trapDiffNode } from "./trap-diff.js";
import { whyAskButton } from "./ai-panel.js";

/**
 * 「为什么不能选」：单选 / 多选每条前面是选项字母，判断题是「错在哪」或「要点」；另有「记忆点」。
 * why 由服务端随参考答案一起给，还没给答案的地方拿不到。getContext 同「问 AI」，追问时带上页面和本次作答。
 */
export function whyNode(question, why, getContext) {
  if (!why) return null;
  const source = h("span", { class: "why-src" }, "AI 整理，仅供参考");
  const tip = why.tip ? h("p", { class: "why-tip" }, h("strong", null, "记忆点："), why.tip) : null;
  if (!why.reasons.length) return h("section", { class: "why" }, tip, source);
  return h("section", { class: "why" },
    h("div", { class: "why-head" }, h("strong", null, why.title), source),
    h("ul", { class: "why-list" }, why.reasons.map((r) => h("li", null,
      r.keys.length ? h("span", { class: "why-keys" }, r.keys.map((k) => h("b", null, k))) : null,
      h("p", null, r.text, " ", whyAskButton(question.stable_id, askText(why, r), getContext))))),
    tip);
}

function askText(why, reason) {
  if (reason.keys.length) return `为什么不选 ${reason.keys.join("、")}？再讲细一点`;
  return why.title === "要点" ? "这道题的要点再讲细一点" : "这句话错在哪？再讲细一点";
}

export function explainNodes(question, getContext) {
  return [
    whyNode(question, question.why, getContext),
    question.analysis ? trapDiffNode(question.analysis_diff) : null,
    question.analysis ? h("div", null, h("strong", null, "解析："), question.analysis) : null,
    question.basis ? h("div", null, h("strong", null, "依据："), question.basis) : null,
  ];
}
