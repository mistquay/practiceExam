// 通用表格：columns = [{ title, render(row) | key, card }]
// options.cards：窄屏把每行排成卡片（只在传了的页面生效，管理后台各表不受影响）。
// card 取值：main 占满一行、act 靠右的操作、label 前面带列名、hide 窄屏不显示，不写就是普通一项。
import { h, empty } from "./dom.js";

export function dataTable(columns, rows, emptyText, { cards = false } = {}) {
  if (!rows.length) return empty(emptyText);
  const cellAttrs = (c) => (cards && c.card ? { class: `c-${c.card}`, "data-label": c.card === "label" ? c.title : null } : null);
  // 宽表格在窄屏内部横向滚动：滚动容器可聚焦，键盘用户才能用方向键滚动（WCAG 2.1.1）
  return h(
    "div",
    { class: "table-wrap", tabindex: "0", role: "region", "aria-label": "数据表格（可横向滚动）" },
    h(
      "table",
      { class: cards ? "table table-cards" : "table" },
      h("thead", null, h("tr", null, columns.map((c) => h("th", { scope: "col" }, c.title)))),
      h(
        "tbody",
        null,
        rows.map((row) =>
          h(
            "tr",
            null,
            columns.map((c) => h("td", cellAttrs(c), c.render ? c.render(row) : row[c.key] ?? "—"))
          )
        )
      )
    )
  );
}
