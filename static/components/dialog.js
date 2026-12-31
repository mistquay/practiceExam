// 统一确认弹窗：替代浏览器原生 confirm，复用 .modal-backdrop / .modal-card 样式。
// 用法：if (!(await confirmDialog({ title: "交卷", message: "确定交卷吗？" }))) return;
import { h } from "./dom.js";
import { onBack } from "./back-close.js";

export function confirmDialog({ title = "请确认", message = "", confirmText = "确定", cancelText = "取消", danger = false } = {}) {
  return new Promise((resolve) => {
    const okBtn = h("button", { type: "button", class: `btn ${danger ? "btn-danger" : "btn-primary"}`, onclick: () => close(true) }, confirmText);
    const cancelBtn = h("button", { type: "button", class: "btn btn-ghost", onclick: () => close(false) }, cancelText);
    const card = h(
      "div",
      { class: "modal-card dialog-card", role: "alertdialog", "aria-modal": "true", "aria-labelledby": "dialog-title", "aria-describedby": "dialog-message" },
      h("h2", { class: "card-title", id: "dialog-title" }, title),
      h("p", { class: "dialog-message", id: "dialog-message" }, message),
      h("div", { class: "dialog-actions" }, cancelBtn, okBtn)
    );
    const backdrop = h("div", { class: "modal-backdrop", onclick: (e) => { if (e.target === backdrop) close(false); } }, card);
    const prevFocus = document.activeElement;

    function onKey(e) {
      if (e.key === "Escape") close(false);
    }

    function close(result) {
      document.removeEventListener("keydown", onKey);
      backdrop.remove();
      release();
      prevFocus?.focus?.({ preventScroll: true });
      resolve(result);
    }

    document.addEventListener("keydown", onKey);
    document.body.appendChild(backdrop);
    const release = onBack(() => close(false));
    (danger ? cancelBtn : okBtn).focus();
  });
}
