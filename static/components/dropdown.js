// 顶栏下拉菜单：按钮 + 面板。点按钮开合；Esc、点外面、焦点移出、选中一项后关闭；上下键、Home / End 在各项间移动。
// 用「展开 / 收起」语义（aria-expanded），面板里仍是普通链接和按钮，读屏和 Tab 顺序不变。
import { h } from "./dom.js";

let seq = 0;

export function dropdown({ label, cls = "", btnCls = "", btnTitle = null }, panelChildren = []) {
  const panel = h("div", { class: "drop-panel", id: `drop-${++seq}` }, panelChildren);
  const btn = h("button", { type: "button", class: `drop-btn ${btnCls}`.trim(), "aria-expanded": "false", "aria-controls": panel.id,
    "aria-label": btnTitle, title: btnTitle, onclick: () => toggle() }, label,
  h("span", { class: "icon drop-caret", "data-icon": "down", "aria-hidden": "true" }));
  const el = h("div", { class: `drop ${cls}`.trim() }, btn, panel);
  const isOpen = () => el.classList.contains("open");
  const items = () => [...panel.querySelectorAll("a, button")].filter((x) => x.offsetParent);

  function toggle(open = !isOpen()) {
    if (open === isOpen()) return;
    el.classList.toggle("open", open);
    btn.setAttribute("aria-expanded", String(open));
    if (open) document.addEventListener("pointerdown", outside);
    else document.removeEventListener("pointerdown", outside);
  }
  function outside(e) { if (!el.contains(e.target)) toggle(false); }

  el.addEventListener("focusout", (e) => { if (e.relatedTarget && !el.contains(e.relatedTarget)) toggle(false); });
  panel.addEventListener("click", (e) => { if (e.target.closest("a, button")) toggle(false); });
  el.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && isOpen()) {
      e.stopPropagation();
      toggle(false);
      btn.focus();
      return;
    }
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
    if (!isOpen()) {
      if (e.target !== btn || e.key !== "ArrowDown") return;
      toggle(true);
    }
    e.preventDefault();
    const list = items();
    const at = list.indexOf(document.activeElement);
    const next = e.key === "Home" ? 0 : e.key === "End" ? list.length - 1
      : e.key === "ArrowDown" ? (at + 1) % list.length : at < 1 ? list.length - 1 : at - 1;
    list[next]?.focus();
  });
  return { el, btn, panel, close: () => toggle(false) };
}
