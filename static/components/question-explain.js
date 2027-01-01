// 对照原文、解析、依据（看题、收藏共用）；没有的就不显示。
import { h } from "./dom.js";
import { trapDiffNode } from "./trap-diff.js";

export function explainNodes(question) {
  return [
    question.analysis ? trapDiffNode(question.analysis_diff) : null,
    question.analysis ? h("div", null, h("strong", null, "解析："), question.analysis) : null,
    question.basis ? h("div", null, h("strong", null, "依据："), question.basis) : null,
  ];
}
