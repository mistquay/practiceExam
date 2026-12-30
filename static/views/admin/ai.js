// AI 设置：全站模型（厂商、地址、密钥、模型、思考档位、测试连接）、是否开放、次数、用量。看不到任何对话内容。
import * as api from "../../api/ai.js";
import { h, mount, loading, errorBox } from "../../components/dom.js";
import { dataTable } from "../../components/table.js";
import { toast, toastError } from "../../components/toast.js";
import { sourceForm } from "../../components/ai-source.js";
import { refreshAi } from "../../components/ai-panel.js";

export async function render(view) {
  const sourceBox = h("div");
  const settingsBox = h("div");
  const usageBox = h("div");
  mount(view,
    h("section", { class: "card" },
      h("h2", { class: "card-title" }, "全站模型"),
      h("p", { class: "hint" }, "全站共用的 AI 来源。厂商选好后会自动填地址；密钥加密保存，页面只显示末 4 位。国外厂商（OpenAI、Claude、Gemini）官方不支持中国大陆使用，能不能连通请用「测试连接」确认。管理员这里可以填内网或本地地址（如本地模型、内网中转）。"),
      sourceBox),
    h("section", { class: "card" },
      h("h2", { class: "card-title" }, "开关与次数"),
      settingsBox),
    h("section", { class: "card" },
      h("h2", { class: "card-title" }, "用量（近 7 天）"),
      h("p", { class: "hint" }, "只记次数和字数（token），不记对话内容。次数只算全站模型；用户自带来源单独列出。"),
      usageBox));

  function renderSettings(s) {
    const open = h("input", { type: "checkbox", checked: s.open_to_users });
    const own = h("input", { type: "checkbox", checked: s.allow_own });
    const perUser = h("input", { class: "input", type: "number", min: 0, step: 1, required: true, value: s.per_user_daily });
    const site = h("input", { class: "input", type: "number", min: 0, step: 1, required: true, value: s.site_daily });
    const save = h("button", { type: "submit", class: "btn btn-primary" }, "保存");
    mount(settingsBox, h("form", { class: "ai-settings-form", onsubmit: async (e) => {
      e.preventDefault();
      save.disabled = true;
      try {
        renderSettings(await api.saveAdminSettings({ open_to_users: open.checked, allow_own: own.checked,
          per_user_daily: Number(perUser.value), site_daily: Number(site.value) }));
        toast("已保存", "success");
        refreshAi();
      } catch (err) { toastError(err); } finally { save.disabled = false; }
    } },
    h("label", { class: "ai-check" }, open, h("span", null, "把全站模型开放给所有用户（关闭时只有管理员自己能用）")),
    h("label", { class: "ai-check" }, own, h("span", null, "允许用户填自己的 AI 来源（关闭全站模型时，用户自己的照样能用）")),
    h("div", { class: "form-grid" },
      h("label", { class: "field" }, h("span", null, "每人每天次数（全站模型）"), perUser),
      h("label", { class: "field" }, h("span", null, "全站每天总次数"), site),
      h("div", { class: "field field-end" }, save)),
    h("p", { class: "hint" }, "全站每天总次数是防止意外花钱的上限；用完后当天所有人都不能再用全站模型。")));
  }

  function renderSource(data) {
    mount(sourceBox, sourceForm({ presets: data.presets, levels: data.levels, source: data.source, keyReady: data.key_ready,
      api: { save: api.saveAdminSource, models: api.adminModels, test: api.testAdminSource },
      onSaved: () => { load(); refreshAi(); } }));
  }

  async function loadUsage() {
    try {
      const { rows } = await api.adminUsage(7);
      mount(usageBox, dataTable([
        { title: "日期", key: "day" },
        { title: "用户", render: (r) => `${r.name || ""}（${r.employee_no}）` },
        { title: "来源", render: (r) => (r.source === "site" ? "全站" : "自带") },
        { title: "次数", key: "requests" },
        { title: "失败", key: "failures" },
        { title: "输入字数", key: "input_tokens" },
        { title: "输出字数", key: "output_tokens" },
      ], rows, "近 7 天没有人用过 AI"));
    } catch (err) { mount(usageBox, errorBox(err)); }
  }

  async function load() {
    mount(sourceBox, loading());
    try {
      const data = await api.getAdminAi();
      renderSource(data);
      renderSettings(data.settings);
    } catch (err) {
      mount(sourceBox, errorBox(err));
    }
    loadUsage();
  }
  load();
}
