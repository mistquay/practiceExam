// 扣字眼判断题「对照原文」：del=题干改掉/多出的字（划掉），ins=原文写法（红色加粗）。
import { h } from "./dom.js";

export function trapDiffNode(diff) {
  if (!Array.isArray(diff) || !diff.length) return null;
  return h(
    "div",
    { class: "trap-diff" },
    h("strong", null, "对照原文："),
    diff.map((p) =>
      p.t === "del" ? h("del", { title: "题干改动" }, p.s) : p.t === "ins" ? h("strong", { class: "trap-ins", title: "原文" }, p.s) : p.s
    )
  );
}
