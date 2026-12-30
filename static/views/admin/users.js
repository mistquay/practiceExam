// 用户管理：CSV 批量导入、单个新增/编辑、多维筛选分页、导出、重置密码、启停、软删除/恢复、详情与强制下线
import {
  importUsers,
  listUsersPage,
  createUser,
  updateUser,
  resetPassword,
  setUserActive,
  softDeleteUser,
  restoreUser,
  getUserDetail,
  revokeUserSessions,
  exportUsers,
} from "../../api/admin.js";
import { getUser } from "../../state/session.js";
import { outsourcingLabel } from "../../state/profile.js";
import { h, mount, loading, errorBox, fmtDateTime } from "../../components/dom.js";
import { dataTable } from "../../components/table.js";
import { toast, toastError } from "../../components/toast.js";
import { confirmDialog } from "../../components/dialog.js";

const PAGE_SIZE = 20;
const CSV_TEMPLATE = "\ufeffemployee_no,name,team,role,initial_password\nE001,张三,配电一班,examinee,Init@12345\n";

// 登录记录从会话表开始有的那天算起：之后建的账号没有记录就是从没登录，更早的账号只能显示暂无记录
function lastLoginText(u, since) {
  if (u.last_login_at) return fmtDateTime(u.last_login_at);
  if (since && u.created_at >= since) return h("span", { class: "badge badge-warn" }, "从没登录");
  return h("span", { class: "hint", title: since ? `登录记录从 ${fmtDateTime(since)} 开始` : "还没有登录记录" }, "暂无记录");
}

export async function render(view) {
  const me = getUser();
  const state = { page: 1, q: "", role: "", status: "", team: "", login: "" };
  const overlays = new Set();

  function trackOverlay(el, cleanup) {
    const entry = { el, cleanup };
    overlays.add(entry);
    return () => {
      if (cleanup) cleanup();
      el.remove();
      overlays.delete(entry);
    };
  }

  /* ---------- 统计条 ---------- */
  const statsBox = h("div", { class: "user-stats" });
  function renderStats(stats) {
    if (!stats) return;
    const pills = [
      ["", "", "全部在用", stats.total],
      ["", "active", "正常", stats.active],
      ["", "inactive", "已停用", stats.inactive],
      ["admin", "", "管理员", stats.admins],
      ["", "deleted", "已删除", stats.deleted],
    ];
    mount(
      statsBox,
      pills.map(([roleVal, statusVal, label, count]) => {
        const active = state.role === roleVal && state.status === statusVal;
        return h(
          "button",
          {
            type: "button",
            class: `stat-pill${active ? " active" : ""}`,
            onclick: () => {
              state.role = roleVal;
              state.status = statusVal;
              roleFilter.value = roleVal;
              statusFilter.value = statusVal;
              state.page = 1;
              search();
            },
          },
          h("span", { class: "k" }, label),
          h("strong", { class: "v num" }, String(count ?? 0))
        );
      })
    );
  }

  /* ---------- CSV 导入与模板下载 ---------- */
  const file = h("input", { type: "file", accept: ".csv,text/csv", class: "input" });
  const importBtn = h("button", { type: "button", class: "btn btn-primary" }, "导入");
  const templateBtn = h("button", { type: "button", class: "btn btn-ghost btn-sm", onclick: downloadTemplate }, "下载 CSV 模板");
  const importResult = h("div");

  function downloadTemplate() {
    const blob = new Blob([CSV_TEMPLATE], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "用户导入模板.csv";
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  importBtn.addEventListener("click", async () => {
    if (!file.files.length) {
      toast("请先选择 CSV 文件", "warning");
      return;
    }
    importBtn.disabled = true;
    mount(importResult, loading("正在导入…"));
    try {
      const r = await importUsers(file.files[0]);
      const errors = r.errors || [];
      mount(
        importResult,
        h(
          "div",
          { class: `alert ${errors.length ? "alert-warning" : "alert-success"}` },
          `新增 ${r.created ?? 0} 人，更新 ${r.updated ?? 0} 人，失败 ${errors.length} 行`
        ),
        errors.length
          ? dataTable(
              [
                { title: "行号", key: "line" },
                { title: "原因", key: "message" },
              ],
              errors
            )
          : null
      );
      state.page = 1;
      search();
    } catch (err) {
      mount(importResult, errorBox(err));
    } finally {
      importBtn.disabled = false;
    }
  });

  /* ---------- 筛选控件（保持 <main> 内唯一搜索表单） ---------- */
  const keyword = h("input", { class: "input", placeholder: "用户名 / 姓名" });
  const roleFilter = h(
    "select",
    { class: "input", "aria-label": "角色筛选" },
    h("option", { value: "" }, "全部角色"),
    h("option", { value: "examinee" }, "考生"),
    h("option", { value: "admin" }, "管理员")
  );
  const statusFilter = h(
    "select",
    { class: "input", "aria-label": "状态筛选" },
    h("option", { value: "" }, "在用与停用"),
    h("option", { value: "active" }, "仅正常"),
    h("option", { value: "inactive" }, "仅停用"),
    h("option", { value: "deleted" }, "已软删除"),
    h("option", { value: "all" }, "全部（含已删）")
  );
  const teamFilter = h("select", { class: "input", "aria-label": "班组筛选" }, h("option", { value: "" }, "全部班组"));
  const loginFilter = h(
    "select",
    { class: "input", "aria-label": "登录情况筛选" },
    h("option", { value: "" }, "全部登录情况"),
    h("option", { value: "never" }, "从没登录"),
    h("option", { value: "stale" }, "30 天以上没登录")
  );
  const listBox = h("div");
  const pagerBox = h("div", { class: "actions" });

  function applyFiltersFromControls() {
    state.q = keyword.value.trim();
    state.role = roleFilter.value;
    state.status = statusFilter.value;
    state.team = teamFilter.value;
    state.login = loginFilter.value;
    state.page = 1;
    search();
  }
  roleFilter.addEventListener("change", applyFiltersFromControls);
  statusFilter.addEventListener("change", applyFiltersFromControls);
  teamFilter.addEventListener("change", applyFiltersFromControls);
  loginFilter.addEventListener("change", applyFiltersFromControls);

  /* ---------- 临时密码复制弹窗 ---------- */
  function showTempPasswordModal(title, employeeNo, tempPassword, extraHint) {
    let closeFn;
    const copyBtn = h("button", {
      type: "button",
      class: "btn btn-primary",
      onclick: async () => {
        try {
          await navigator.clipboard.writeText(tempPassword);
          toast("临时密码已复制到剪贴板", "success");
        } catch {
          toast("请手动选中密码复制", "warning");
        }
      },
    }, "复制密码");
    const backdrop = h(
      "div",
      { class: "modal-backdrop", onclick: (e) => { if (e.target === backdrop) closeFn(); } },
      h(
        "div",
        { class: "modal-card", role: "dialog", "aria-modal": "true" },
        h("div", { class: "row-between" },
          h("h2", { class: "card-title" }, title),
          h("button", { type: "button", class: "icon-btn", "aria-label": "关闭", onclick: () => closeFn() },
            h("span", { class: "icon", "data-icon": "close" }))),
        h("p", null, "账号：", h("strong", null, employeeNo)),
        h("div", { class: "temp-pwd-box" }, h("code", null, tempPassword)),
        h("p", { class: "hint" }, extraHint || "临时密码仅本次展示，不落明文存储。请线下告知本人并要求登录后尽快修改。"),
        h("div", { class: "actions" }, copyBtn, h("button", { type: "button", class: "btn btn-outline", onclick: () => closeFn() }, "我已记录"))
      )
    );
    const onKey = (e) => { if (e.key === "Escape") closeFn(); };
    document.addEventListener("keydown", onKey);
    document.body.appendChild(backdrop);
    closeFn = trackOverlay(backdrop, () => document.removeEventListener("keydown", onKey));
    copyBtn.focus();
  }

  /* ---------- 新增 / 编辑用户弹窗（挂到 body） ---------- */
  function openUserModal(existing) {
    const isEdit = !!existing;
    let closeFn;
    const empInput = h("input", {
      class: "input",
      value: existing?.employee_no || "",
      disabled: isEdit,
      required: true,
      placeholder: "2-64位字母/数字/下划线/短横线",
    });
    const nameInput = h("input", {
      class: "input",
      value: existing?.name || "",
      required: true,
      maxlength: 64,
      placeholder: "真实姓名",
    });
    const teamInput = h("input", {
      class: "input",
      value: existing?.team || "",
      maxlength: 64,
      placeholder: "单位或班组（可选）",
    });
    const roleInput = h(
      "select",
      { class: "input", disabled: isEdit && me && Number(me.id) === Number(existing.id) },
      h("option", { value: "examinee", selected: (existing?.role || "examinee") === "examinee" }, "考生"),
      h("option", { value: "admin", selected: existing?.role === "admin" }, "管理员")
    );
    const pwdInput = h("input", {
      class: "input",
      type: "password",
      autocomplete: "new-password",
      placeholder: "留空则自动生成 12 位临时密码",
    });
    const msg = h("div", { class: "form-message", role: "alert" });
    const submitBtn = h("button", { type: "submit", class: "btn btn-primary" }, isEdit ? "保存修改" : "创建用户");

    async function onSubmit(e) {
      e.preventDefault();
      msg.textContent = "";
      submitBtn.disabled = true;
      try {
        if (isEdit) {
          await updateUser(existing.id, {
            name: nameInput.value.trim(),
            team: teamInput.value.trim(),
            role: roleInput.value,
          });
          toast("用户信息已更新", "success");
          closeFn();
          search();
        } else {
          const res = await createUser({
            employee_no: empInput.value.trim(),
            name: nameInput.value.trim(),
            team: teamInput.value.trim(),
            role: roleInput.value,
            password: pwdInput.value || undefined,
          });
          toast("用户已创建", "success");
          closeFn();
          search();
          if (res && res.temp_password) {
            showTempPasswordModal("用户创建成功", res.employee_no, res.temp_password);
          }
        }
      } catch (err) {
        msg.textContent = err.message || "保存失败";
      } finally {
        submitBtn.disabled = false;
      }
    }

    const backdrop = h(
      "div",
      { class: "modal-backdrop", onclick: (e) => { if (e.target === backdrop) closeFn(); } },
      h(
        "div",
        { class: "modal-card", role: "dialog", "aria-modal": "true" },
        h("div", { class: "row-between" },
          h("h2", { class: "card-title" }, isEdit ? `编辑用户 · ${existing.employee_no}` : "新增用户"),
          h("button", { type: "button", class: "icon-btn", "aria-label": "关闭", onclick: () => closeFn() },
            h("span", { class: "icon", "data-icon": "close" }))),
        h(
          "form",
          { class: "form", onsubmit: onSubmit },
          h("label", { class: "field" }, h("span", null, "用户名"), empInput),
          h("label", { class: "field" }, h("span", null, "姓名"), nameInput),
          h("label", { class: "field" }, h("span", null, "单位/班组"), teamInput),
          h("label", { class: "field" }, h("span", null, "角色"), roleInput),
          !isEdit
            ? [
                h("label", { class: "field" }, h("span", null, "初始密码（可选）"), pwdInput),
                h("p", { class: "hint" }, "若自定义密码，需至少 8 位且包含字母和数字；留空将自动生成临时密码。"),
              ]
            : null,
          msg,
          h("div", { class: "actions" }, submitBtn, h("button", { type: "button", class: "btn btn-ghost", onclick: () => closeFn() }, "取消"))
        )
      )
    );
    const onKey = (e) => { if (e.key === "Escape") closeFn(); };
    document.addEventListener("keydown", onKey);
    document.body.appendChild(backdrop);
    closeFn = trackOverlay(backdrop, () => document.removeEventListener("keydown", onKey));
    (isEdit ? nameInput : empInput).focus();
  }

  /* ---------- 用户详情抽屉（挂到 body） ---------- */
  function openDetailDrawer(user) {
    let closeFn;
    const body = h("div", { class: "dr-body" }, loading("正在加载用户详情…"));
    const scrim = h("div", { class: "scrim show", onclick: () => closeFn() });
    const drawer = h(
      "aside",
      { class: "drawer show", role: "dialog", "aria-modal": "true", "aria-label": `用户详情 ${user.name}` },
      h(
        "div",
        { class: "dr-head" },
        h(
          "div",
          { class: "row-between" },
          h("h2", { class: "card-title" }, `${user.name}（${user.employee_no}）`),
          h("button", { type: "button", class: "icon-btn", "aria-label": "关闭详情", onclick: () => closeFn() },
            h("span", { class: "icon", "data-icon": "close" }))
        ),
        h("p", { class: "hint" }, `${user.role === "admin" ? "管理员" : "考生"} · ${user.team || "未设班组"}`)
      ),
      body
    );
    const onKey = (e) => { if (e.key === "Escape") closeFn(); };
    document.addEventListener("keydown", onKey);
    document.body.append(scrim, drawer);
    const wrap = { remove() { scrim.remove(); drawer.remove(); } };
    closeFn = trackOverlay(wrap, () => document.removeEventListener("keydown", onKey));

    async function loadDetail() {
      mount(body, loading("正在加载用户详情…"));
      try {
        const detail = await getUserDetail(user.id);
        const u = detail.user;
        const st = detail.stats;
        const prof = detail.study_profile;
        const direction = prof?.outsourcing ? outsourcingLabel(prof.outsourcing)
          : [prof?.person_category, prof?.specialty_name].filter(Boolean).join(" · ");
        const sessions = detail.sessions || [];
        const recent = detail.recent_exams || [];

        const kickBtn = h("button", {
          type: "button",
          class: "btn btn-outline btn-sm",
          disabled: sessions.length === 0,
          onclick: async () => {
            if (!(await confirmDialog({ title: "强制下线", confirmText: "强制下线", danger: true, message: `确定强制下线 ${u.name}（${u.employee_no}）的全部活跃会话？` }))) return;
            kickBtn.disabled = true;
            try {
              const r = await revokeUserSessions(u.id);
              toast(`已强制下线 ${r.revoked_sessions ?? 0} 个会话`, "success");
              loadDetail();
              search();
            } catch (err) {
              toastError(err);
              kickBtn.disabled = false;
            }
          },
        }, "强制下线");

        mount(
          body,
          h("div", { class: "detail-section" },
            h("h3", null, "账号状态"),
            h("div", { class: "detail-grid" },
              h("div", { class: "detail-item" }, h("small", { class: "hint" }, "状态"), h("div", null, u.deleted_at ? "已软删除" : u.active ? "正常" : "已停用")),
              h("div", { class: "detail-item" }, h("small", { class: "hint" }, "密码状态"), h("div", null, u.must_change_password ? "待修改初始/临时密码" : "已设个人密码")),
              h("div", { class: "detail-item" }, h("small", { class: "hint" }, "创建时间"), h("div", null, fmtDateTime(u.created_at))),
              h("div", { class: "detail-item" }, h("small", { class: "hint" }, "最近更新"), h("div", null, fmtDateTime(u.updated_at))),
              h("div", { class: "detail-item" }, h("small", { class: "hint" }, "学习方向"),
                h("div", null, direction || "未设置"))
            )
          ),
          h("div", { class: "detail-section" },
            h("h3", null, "学习与考试概况"),
            h("div", { class: "detail-grid" },
              h("div", { class: "detail-item" }, h("small", { class: "hint" }, "累计练习次数"), h("strong", { class: "num" }, String(st.total_answers))),
              h("div", { class: "detail-item" }, h("small", { class: "hint" }, "已练去重题数"), h("strong", { class: "num" }, String(st.unique_questions))),
              h("div", { class: "detail-item" }, h("small", { class: "hint" }, "最近正确率"), h("strong", { class: "num" }, st.accuracy == null ? "—" : `${st.accuracy}%`)),
              h("div", { class: "detail-item" }, h("small", { class: "hint" }, "错题本"), h("strong", { class: "num" }, `${st.wrong_book} 题`)),
              h("div", { class: "detail-item" }, h("small", { class: "hint" }, "考试次数"), h("strong", { class: "num" }, `${st.total_attempts} 次（通过 ${st.passed_attempts}）`)),
              h("div", { class: "detail-item" }, h("small", { class: "hint" }, "最近练习"), h("div", null, fmtDateTime(st.last_practice_at)))
            )
          ),
          recent.length
            ? h("div", { class: "detail-section" },
                h("h3", null, "最近考试记录"),
                dataTable(
                  [
                    { title: "试卷", render: (e) => (e.exam_mode === "self_service" ? "模拟考试" : e.template_name) },
                    { title: "得分", render: (e) => (e.score != null ? `${e.score}/${e.total_score}` : "—") },
                    { title: "时间", render: (e) => fmtDateTime(e.submitted_at || e.started_at) },
                  ],
                  recent
                )
              )
            : null,
          h("div", { class: "detail-section" },
            h("div", { class: "row-between" }, h("h3", null, `活跃会话（${sessions.length}）`), kickBtn),
            sessions.length
              ? dataTable(
                  [
                    { title: "会话标识", key: "token_hint" },
                    { title: "登录时间", render: (s) => fmtDateTime(s.created_at) },
                    { title: "过期时间", render: (s) => fmtDateTime(s.expires_at) },
                  ],
                  sessions
                )
              : h("p", { class: "hint" }, "当前没有未过期的会话")
          )
        );
      } catch (err) {
        mount(body, errorBox(err));
      }
    }
    loadDetail();
  }

  /* ---------- 行内快捷操作 ---------- */
  async function onReset(user) {
    if (!(await confirmDialog({ title: "重置密码", confirmText: "重置", danger: true, message: `确定重置 ${user.name}（${user.employee_no}）的密码？重置后该账号现有登录会话将立即失效。` }))) return;
    try {
      const r = await resetPassword(user.id);
      if (r && r.temp_password) {
        showTempPasswordModal(
          "密码已重置",
          user.employee_no,
          r.temp_password,
          `已吊销 ${r.revoked_sessions ?? 0} 个旧会话。临时密码仅本次展示，请线下告知本人并要求尽快修改。`
        );
      } else {
        toast("密码已重置", "success");
      }
      search();
    } catch (err) {
      toastError(err);
    }
  }

  async function onToggle(user) {
    const next = !user.active;
    if (!(await confirmDialog({ title: next ? "启用账号" : "停用账号", danger: !next, message: `确定${next ? "启用" : "停用"} ${user.name}（${user.employee_no}）？` }))) return;
    try {
      await setUserActive(user.id, next);
      toast(next ? "已启用" : "已停用并下线旧会话", "success");
      search();
    } catch (err) {
      toastError(err);
    }
  }

  async function onSoftDelete(user) {
    if (!(await confirmDialog({ title: "软删除账号", confirmText: "软删除", danger: true, message: `确定软删除 ${user.name}（${user.employee_no}）？\n账号将从默认列表隐藏并禁止登录，历史成绩、练习和审计记录会完整保留，后续可在「已软删除」中恢复。` }))) return;
    try {
      await softDeleteUser(user.id);
      toast("用户已软删除（可随时恢复）", "success");
      search();
    } catch (err) {
      toastError(err);
    }
  }

  async function onRestore(user) {
    if (!(await confirmDialog({ title: "恢复账号", message: `确定恢复 ${user.name}（${user.employee_no}）并重新启用？` }))) return;
    try {
      await restoreUser(user.id);
      toast("用户已恢复并启用", "success");
      search();
    } catch (err) {
      toastError(err);
    }
  }

  function renderStatusBadge(u) {
    const nodes = [];
    if (u.deleted_at) {
      nodes.push(h("span", { class: "badge badge-muted" }, "已删除"));
    } else if (u.active === false) {
      nodes.push(h("span", { class: "badge badge-bad" }, "停用"));
    } else {
      nodes.push(h("span", { class: "badge badge-ok" }, "正常"));
    }
    if (!u.deleted_at && u.active !== false && u.active_sessions > 0) {
      nodes.push(h("span", { class: "badge badge-online", title: `${u.active_sessions} 个未过期的登录会话` }, `会话 ${u.active_sessions}`));
    }
    if (!u.deleted_at && u.must_change_password) {
      nodes.push(h("span", { class: "badge badge-warn", title: "尚未使用个人密码" }, "待改密"));
    }
    return h("div", { class: "actions-inline" }, nodes);
  }

  function syncTeamOptions(teams) {
    const cur = state.team;
    mount(
      teamFilter,
      h("option", { value: "" }, "全部班组"),
      (teams || []).map((t) => h("option", { value: t }, t))
    );
    teamFilter.value = cur;
  }

  async function search() {
    mount(listBox, loading());
    mount(pagerBox);
    try {
      const data = await listUsersPage({
        q: state.q || undefined,
        role: state.role || undefined,
        status: state.status || undefined,
        team: state.team || undefined,
        login: state.login || undefined,
        page: state.page,
        page_size: PAGE_SIZE,
      });
      renderStats(data.stats);
      syncTeamOptions(data.teams);
      const rows = data.users || [];
      mount(
        listBox,
        dataTable(
          [
            { title: "用户名", render: (u) => h("span", { class: "user-no" }, u.employee_no) },
            { title: "姓名", key: "name" },
            { title: "单位/班组", render: (u) => u.team || "—" },
            { title: "角色", render: (u) => (u.role === "admin" ? "管理员" : "考生") },
            { title: "状态", render: renderStatusBadge },
            { title: "最近登录", render: (u) => lastLoginText(u, data.login_records_since) },
            {
              title: "操作",
              render: (u) => {
                const isSelf = me && Number(me.id) === Number(u.id);
                if (u.deleted_at) {
                  return h(
                    "div",
                    { class: "actions-inline" },
                    h("button", { type: "button", class: "btn btn-ghost btn-sm", onclick: () => openDetailDrawer(u) }, "详情"),
                    h("button", { type: "button", class: "btn btn-primary btn-sm", onclick: () => onRestore(u) }, "恢复")
                  );
                }
                return h(
                  "div",
                  { class: "actions-inline" },
                  h("button", { type: "button", class: "btn btn-ghost btn-sm", onclick: () => openDetailDrawer(u) }, "详情"),
                  h("button", { type: "button", class: "btn btn-ghost btn-sm", onclick: () => openUserModal(u) }, "编辑"),
                  h("button", { type: "button", class: "btn btn-ghost btn-sm", onclick: () => onReset(u) }, "重置密码"),
                  h("button", {
                    type: "button",
                    class: "btn btn-ghost btn-sm",
                    disabled: isSelf && u.active !== false,
                    title: isSelf ? "不能停用当前登录账号" : "",
                    onclick: () => onToggle(u),
                  }, u.active === false ? "启用" : "停用"),
                  h("button", {
                    type: "button",
                    class: "btn btn-ghost btn-ghost-danger btn-sm",
                    disabled: isSelf,
                    title: isSelf ? "不能删除当前登录账号" : "软删除（保留历史成绩，可恢复）",
                    onclick: () => onSoftDelete(u),
                  }, "删除")
                );
              },
            },
          ],
          rows,
          "没有匹配的用户"
        )
      );
      const total = data.total ?? rows.length;
      const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
      if (total > 0) {
        mount(
          pagerBox,
          h("button", {
            type: "button",
            class: "btn btn-outline btn-sm",
            disabled: state.page <= 1,
            onclick: () => { state.page = Math.max(1, state.page - 1); search(); },
          }, "上一页"),
          h("span", { class: "hint" }, `第 ${state.page} / ${totalPages} 页 · 共 ${total} 人`),
          h("button", {
            type: "button",
            class: "btn btn-outline btn-sm",
            disabled: state.page >= totalPages,
            onclick: () => { state.page += 1; search(); },
          }, "下一页")
        );
      }
    } catch (err) {
      mount(listBox, errorBox(err));
    }
  }

  async function onExport() {
    try {
      await exportUsers({
        q: state.q || undefined,
        role: state.role || undefined,
        status: state.status || undefined,
        team: state.team || undefined,
        login: state.login || undefined,
      });
    } catch (err) {
      toastError(err);
    }
  }

  mount(
    view,
    h(
      "section",
      { class: "card" },
      h("div", { class: "row-between" }, h("h2", { class: "card-title" }, "批量导入用户（CSV）"), templateBtn),
      h(
        "p",
        { class: "hint" },
        "UTF-8 编码，首行为表头：employee_no,name,team,role,initial_password。用户名唯一；已存在的用户名按更新处理；role 取 admin / examinee。"
      ),
      h("div", { class: "row-inline" }, file, importBtn),
      importResult
    ),
    h(
      "section",
      { class: "card" },
      h(
        "div",
        { class: "row-between" },
        h("h2", { class: "card-title" }, "用户列表"),
        h(
          "div",
          { class: "actions-inline" },
          h("button", { type: "button", class: "btn btn-primary btn-sm", onclick: () => openUserModal(null) }, "新增用户"),
          h("button", { type: "button", class: "btn btn-outline btn-sm", onclick: onExport }, "导出 CSV")
        )
      ),
      statsBox,
      h(
        "form",
        { class: "filter-bar", onsubmit: (e) => (e.preventDefault(), applyFiltersFromControls()) },
        keyword,
        roleFilter,
        statusFilter,
        teamFilter,
        loginFilter,
        h("button", { type: "submit", class: "btn btn-outline" }, "查询")
      ),
      listBox,
      pagerBox
    )
  );
  search();

  return () => {
    for (const entry of [...overlays]) {
      if (entry.cleanup) entry.cleanup();
      entry.el.remove();
    }
    overlays.clear();
  };
}
