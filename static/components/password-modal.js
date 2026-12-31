// 本人修改密码弹窗：挂到 body，改密成功后更新内存会话并关闭。
import * as authApi from "../api/auth.js";
import { getUser, setSession } from "../state/session.js";
import { h, mount } from "./dom.js";
import { toast } from "./toast.js";
import { onBack } from "./back-close.js";

let activeClose = null;

export function closePasswordModal() {
  if (typeof activeClose === "function") activeClose();
}

export function openPasswordModal({ forced = false, onChanged } = {}) {
  closePasswordModal();
  const current = h("input", {
    class: "input",
    type: "password",
    name: "current_password",
    autocomplete: "current-password",
    required: true,
  });
  const next = h("input", {
    class: "input",
    type: "password",
    name: "new_password",
    autocomplete: "new-password",
    required: true,
    minlength: 8,
    maxlength: 72,
  });
  const confirm = h("input", {
    class: "input",
    type: "password",
    name: "confirm_new_password",
    autocomplete: "new-password",
    required: true,
  });
  const msg = h("div", { class: "form-message", role: "alert" });
  const submitBtn = h("button", { type: "submit", class: "btn btn-primary" }, "保存新密码");
  const cancelBtn = h("button", { type: "button", class: "btn btn-ghost", onclick: () => close() }, "取消");

  async function onSubmit(event) {
    event.preventDefault();
    msg.textContent = "";
    if (next.value !== confirm.value) {
      msg.textContent = "两次输入的新密码不一致";
      confirm.focus();
      return;
    }
    if (current.value === next.value) {
      msg.textContent = "新密码不能与当前密码相同";
      next.focus();
      return;
    }
    submitBtn.disabled = true;
    submitBtn.textContent = "正在保存…";
    try {
      await authApi.changePassword({
        currentPassword: current.value,
        newPassword: next.value,
      });
      const user = getUser();
      if (user) setSession({ ...user, must_change_password: false });
      toast("密码已修改，其他设备会话已自动下线", "success");
      close();
      if (typeof onChanged === "function") onChanged();
    } catch (err) {
      msg.textContent = err.message || "修改密码失败";
    } finally {
      submitBtn.disabled = false;
      submitBtn.textContent = "保存新密码";
    }
  }

  const card = h(
    "div",
    { class: "modal-card", role: "dialog", "aria-modal": "true", "aria-labelledby": "pwd-modal-title" },
    h(
      "div",
      { class: "row-between" },
      h("h2", { class: "card-title", id: "pwd-modal-title" }, forced ? "请修改初始/临时密码" : "修改密码"),
      h("button", { type: "button", class: "icon-btn", "aria-label": "关闭", onclick: () => close() },
        h("span", { class: "icon", "data-icon": "close" }))
    ),
    forced
      ? h("p", { class: "hint" }, "你正在使用管理员分配的初始或临时密码，建议立即更换为个人密码。")
      : null,
    h(
      "form",
      { class: "form", onsubmit: onSubmit },
      h("label", { class: "field" }, h("span", null, "当前密码"), current),
      h("label", { class: "field" }, h("span", null, "新密码"), next),
      h("p", { class: "hint" }, "至少 8 位，包含字母和数字，不含空白字符。"),
      h("label", { class: "field" }, h("span", null, "确认新密码"), confirm),
      msg,
      h("div", { class: "actions" }, submitBtn, cancelBtn)
    )
  );

  const backdrop = h(
    "div",
    {
      class: "modal-backdrop",
      onclick: (e) => {
        if (e.target === backdrop) close();
      },
    },
    card
  );

  function onKey(e) {
    if (e.key === "Escape") close();
  }

  function close() {
    document.removeEventListener("keydown", onKey);
    current.value = next.value = confirm.value = "";
    backdrop.remove();
    release();
    if (activeClose === close) activeClose = null;
  }

  activeClose = close;
  document.addEventListener("keydown", onKey);
  document.body.appendChild(backdrop);
  const release = onBack(close);
  current.focus();
  return close;
}
