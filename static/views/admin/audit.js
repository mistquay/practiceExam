// 操作审计日志：按动作类型、操作人/目标关键词筛选与分页查看。
import { listAudit } from "../../api/admin.js";
import { h, mount, loading, errorBox, fmtDateTime } from "../../components/dom.js";
import { dataTable } from "../../components/table.js";

const PAGE = 50;

const ACTION_LABELS = {
  "user.bootstrap_admin": "初始化管理员",
  "user.register": "用户自助注册",
  "user.import": "CSV 批量导入用户",
  "user.create": "手动创建用户",
  "user.update": "编辑用户信息",
  "user.active": "启停用户",
  "user.reset_password": "重置用户密码",
  "user.change_password": "用户修改密码",
  "user.soft_delete": "软删除用户",
  "user.restore": "恢复用户",
  "user.revoke_sessions": "强制下线会话",
  "user.export": "导出用户清单",
  "bank.import": "导入题库",
  "bank.publish": "发布题库",
  "bank.export": "导出题库",
  "template.status": "切换模板状态",
  "batch.create": "创建考试场次",
  "batch.status": "切换场次状态",
  "exam.start": "开始考试",
  "exam.submit": "提交试卷",
  "self_test.start": "开始模拟考试",
  "self_test.rate": "简答题自评",
  "grading.manual": "人工阅卷",
  "registration.settings": "修改注册设置",
  "registration.invite_create": "生成邀请码",
  "registration.invite_revoke": "作废邀请码",
  "ai.settings": "修改 AI 开关与次数",
  "ai.site": "修改全站 AI 模型",
  "ai.own": "修改自带 AI 来源",
  "ai.own_delete": "删除自带 AI 来源",
};

function labelOf(action) {
  return ACTION_LABELS[action] ? `${ACTION_LABELS[action]} (${action})` : action;
}

function summarize(value) {
  if (!value) return "—";
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return text.length > 120 ? `${text.slice(0, 120)}…` : text;
}

export async function render(view) {
  let offset = 0;
  let actionsLoaded = false;

  const keyword = h("input", { class: "input", placeholder: "操作人 / 目标 / 说明" });
  const actionSelect = h("select", { class: "input", "aria-label": "按操作类型筛选" }, h("option", { value: "" }, "全部操作"));
  const body = h("div");
  const pager = h("div", { class: "actions" });

  function resetAndLoad() {
    offset = 0;
    load();
  }

  actionSelect.addEventListener("change", resetAndLoad);

  mount(
    view,
    h(
      "section",
      { class: "card" },
      h("h2", { class: "card-title" }, "操作审计日志"),
      h(
        "form",
        { class: "filter-bar", onsubmit: (e) => (e.preventDefault(), resetAndLoad()) },
        keyword,
        actionSelect,
        h("button", { type: "submit", class: "btn btn-outline" }, "查询")
      ),
      body,
      pager
    )
  );

  async function load() {
    mount(body, loading());
    mount(pager);
    try {
      const data = await listAudit({
        limit: PAGE,
        offset,
        q: keyword.value.trim() || undefined,
        action: actionSelect.value || undefined,
      });
      if (!actionsLoaded && Array.isArray(data.actions)) {
        actionsLoaded = true;
        const cur = actionSelect.value;
        mount(
          actionSelect,
          h("option", { value: "" }, "全部操作"),
          data.actions.map((a) => h("option", { value: a }, labelOf(a)))
        );
        actionSelect.value = cur;
      }
      const rows = data.items || [];
      mount(
        body,
        dataTable(
          [
            { title: "时间", render: (r) => fmtDateTime(r.at) },
            { title: "操作人", key: "actor" },
            { title: "动作", render: (r) => ACTION_LABELS[r.action] || r.action },
            { title: "目标", key: "target" },
            { title: "说明", render: (r) => r.detail || "—" },
            {
              title: "变更记录",
              render: (r) => h("span", { class: "hint", title: r.after_value || "" }, summarize(r.after_value)),
            },
          ],
          rows,
          "没有匹配的审计记录"
        )
      );
      const total = typeof data.total === "number" ? data.total : rows.length;
      const pageNum = Math.floor(offset / PAGE) + 1;
      const totalPages = Math.max(1, Math.ceil(total / PAGE));
      mount(
        pager,
        h("button", {
          type: "button",
          class: "btn btn-outline btn-sm",
          disabled: offset === 0,
          onclick: () => { offset = Math.max(0, offset - PAGE); load(); },
        }, "上一页"),
        h("span", { class: "hint" }, `第 ${pageNum} / ${totalPages} 页 · 共 ${total} 条`),
        h("button", {
          type: "button",
          class: "btn btn-outline btn-sm",
          disabled: offset + rows.length >= total,
          onclick: () => { offset += PAGE; load(); },
        }, "下一页")
      );
    } catch (err) {
      mount(body, errorBox(err));
    }
  }

  load();
}
