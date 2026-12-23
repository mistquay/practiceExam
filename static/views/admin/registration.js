// 注册设置：注册方式、用户总数上限、邀请码。只约束自助注册，管理员新建/导入用户不受影响。
import { getRegistration, updateRegistration, createInvite, revokeInvite } from "../../api/admin.js";
import { h, mount, loading, errorBox, fmtDateTime } from "../../components/dom.js";
import { dataTable } from "../../components/table.js";
import { toast, toastError } from "../../components/toast.js";
import { confirmDialog } from "../../components/dialog.js";

const MODES = [
  { value: "open", title: "开放注册", hint: "任何人都可以注册" },
  { value: "invite", title: "邀请注册", hint: "注册时必须填写有效邀请码" },
  { value: "closed", title: "关闭注册", hint: "不允许新注册" },
];

function inviteStatus(i) {
  if (i.revoked_at) return h("span", { class: "badge badge-muted" }, "已作废");
  if (i.used_count >= i.max_uses) return h("span", { class: "badge" }, "已用完");
  return h("span", { class: "badge badge-ok" }, "可用");
}

export async function render(view) {
  const settingsBox = h("div");
  const inviteForm = h("div");
  const inviteList = h("div");
  mount(
    view,
    h("section", { class: "card" },
      h("h2", { class: "card-title" }, "注册方式"),
      h("p", { class: "hint" }, "只影响注册页自助注册；在「用户」页由管理员新建或导入的账号不受限制。关闭注册或人数已满时，注册页统一提示「系统当前负载较高，暂停新用户注册」。"),
      settingsBox),
    h("section", { class: "card" },
      h("h2", { class: "card-title" }, "邀请码"),
      h("p", { class: "hint" }, "仅在「邀请注册」时需要。用完或作废后不能再用。"),
      inviteForm,
      inviteList)
  );

  function renderSettings(data) {
    const mode = h("select", { class: "input", name: "mode" },
      MODES.map((m) => h("option", { value: m.value, selected: m.value === data.mode }, `${m.title}：${m.hint}`)));
    const maxUsers = h("input", { class: "input", type: "number", min: 1, step: 1, name: "max_users",
      placeholder: "留空表示不限", value: data.max_users ?? "" });
    const save = h("button", { type: "submit", class: "btn btn-primary" }, "保存");

    async function onSave(event) {
      event.preventDefault();
      save.disabled = true;
      try {
        const next = await updateRegistration({ mode: mode.value, max_users: maxUsers.value ? Number(maxUsers.value) : null });
        toast("注册设置已保存", "success");
        renderAll(next);
      } catch (err) {
        toastError(err);
      } finally {
        save.disabled = false;
      }
    }

    mount(settingsBox,
      h("form", { class: "form-grid", onsubmit: onSave },
        h("label", { class: "field" }, h("span", null, "注册方式"), mode),
        h("label", { class: "field" }, h("span", null, "用户总数上限"), maxUsers),
        h("div", { class: "field field-end" }, save)),
      h("p", { class: "hint" }, `当前用户数 ${data.user_count}（不含已删除用户，含管理员）`,
        data.max_users ? `，上限 ${data.max_users}${data.user_count >= data.max_users ? "，已满" : ""}` : "，不限人数"));
  }

  function renderInviteForm() {
    const maxUses = h("input", { class: "input", type: "number", min: 1, step: 1, value: 1, required: true });
    const note = h("input", { class: "input", maxlength: 100, placeholder: "可选，例如发给谁" });
    const submit = h("button", { type: "submit", class: "btn btn-primary" }, "生成邀请码");

    async function onCreate(event) {
      event.preventDefault();
      submit.disabled = true;
      try {
        const created = await createInvite({ max_uses: Number(maxUses.value), note: note.value });
        toast(`已生成邀请码 ${created.code}`, "success");
        note.value = "";
        load();
      } catch (err) {
        toastError(err);
      } finally {
        submit.disabled = false;
      }
    }

    mount(inviteForm,
      h("form", { class: "form-grid", onsubmit: onCreate },
        h("label", { class: "field" }, h("span", null, "可用次数"), maxUses),
        h("label", { class: "field" }, h("span", null, "备注"), note),
        h("div", { class: "field field-end" }, submit)));
  }

  async function onRevoke(i) {
    if (!(await confirmDialog({ title: "作废邀请码", danger: true, message: `确定作废邀请码 ${i.code}？作废后不能再用于注册。` }))) return;
    try {
      await revokeInvite(i.id);
      toast("已作废", "success");
      load();
    } catch (err) {
      toastError(err);
    }
  }

  function renderInvites(invites) {
    mount(inviteList, dataTable(
      [
        { title: "邀请码", render: (i) => h("code", null, i.code) },
        { title: "已用 / 可用", render: (i) => `${i.used_count} / ${i.max_uses}` },
        { title: "使用者", render: (i) => i.used_by.length ? i.used_by.join("、") : "—" },
        { title: "状态", render: inviteStatus },
        { title: "备注", render: (i) => i.note || "—" },
        { title: "生成时间", render: (i) => fmtDateTime(i.created_at) },
        {
          title: "操作",
          render: (i) => i.revoked_at || i.used_count >= i.max_uses
            ? "—"
            : h("button", { class: "btn btn-ghost btn-sm", onclick: () => onRevoke(i) }, "作废"),
        },
      ],
      invites,
      "还没有邀请码"
    ));
  }

  function renderAll(data) {
    renderSettings(data);
    renderInvites(data.invites);
  }

  async function load() {
    try {
      renderAll(await getRegistration());
    } catch (err) {
      mount(settingsBox, errorBox(err));
    }
  }

  mount(settingsBox, loading());
  renderInviteForm();
  load();
}
