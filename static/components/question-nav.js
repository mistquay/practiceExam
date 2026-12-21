// 题号导航：statusOf(i) 返回附加的 class（如 "current"、"done"、"is-right"、"is-wrong"，可叠加 "marked"）
// 状态同时写入可读名称，读屏用户不依赖颜色即可知道每题进度。
// 增量复用按钮节点，避免每次切题或勾选选项都销毁重建 100~200 个 DOM 节点。
import { h, mount } from "./dom.js";

const STATUS_TEXT = { "is-right": "答对", "is-wrong": "答错", done: "已作答" };
const pickHandlers = new WeakMap();

function applyItemState(btn, i, statusClass) {
  const classes = (statusClass || "").split(/\s+/).filter(Boolean);
  const state = classes.map((c) => STATUS_TEXT[c]).find(Boolean);
  const nextClass = classes.length ? `nav-item ${classes.join(" ")}` : "nav-item";
  if (btn.className !== nextClass) btn.className = nextClass;
  const marked = classes.includes("marked") ? "，已标记" : "";
  const nextLabel = `第 ${i + 1} 题${state ? `，${state}` : "，未作答"}${marked}`;
  if (btn.getAttribute("aria-label") !== nextLabel) btn.setAttribute("aria-label", nextLabel);
  if (classes.includes("current")) {
    if (btn.getAttribute("aria-current") !== "step") btn.setAttribute("aria-current", "step");
  } else if (btn.hasAttribute("aria-current")) {
    btn.removeAttribute("aria-current");
  }
}

export function updateNavItem(container, i, statusClass) {
  const btn = container.children[i];
  if (btn) applyItemState(btn, i, statusClass);
}

export function renderNav(container, count, { statusOf, onPick }) {
  container.setAttribute("role", "navigation");
  container.setAttribute("aria-label", "题号导航");
  pickHandlers.set(container, onPick);
  if (container.children.length === count && container.dataset.navCount === String(count)) {
    for (let i = 0; i < count; i++) {
      applyItemState(container.children[i], i, statusOf(i));
    }
    return;
  }
  container.dataset.navCount = String(count);
  const buttons = Array.from({ length: count }, (_, i) => {
    const btn = h(
      "button",
      {
        type: "button",
        class: "nav-item",
        onclick: () => pickHandlers.get(container)?.(i),
      },
      String(i + 1)
    );
    applyItemState(btn, i, statusOf(i));
    return btn;
  });
  const focused = Array.prototype.indexOf.call(container.children, document.activeElement);
  mount(container, buttons);
  if (focused >= 0) buttons[focused]?.focus({ preventScroll: true });
}
