// AI 来源表单：管理员的全站模型和用户自己的来源共用。密钥只进不出，已保存时只显示末 4 位。
import { h, mount } from "./dom.js";
import { toast, toastError } from "./toast.js";

/**
 * sourceForm({ presets, levels, source, keyReady, api: { save, models, test, remove? }, onSaved })
 * 返回表单节点。api.* 接收表单值 { provider, base_url, model, thinking, api_key }。
 */
export function sourceForm({ presets, levels, source, keyReady, api, onSaved }) {
  const cur = source || { provider: "", base_url: "", model: "", thinking: "auto" };
  const provider = h("select", { class: "input", name: "provider", required: true },
    h("option", { value: "" }, "请选择"),
    presets.map((p) => h("option", { value: p.id, selected: p.id === cur.provider }, p.name)));
  const baseUrl = h("input", { class: "input", name: "base_url", value: cur.base_url, required: true, placeholder: "https://…" });
  const apiKey = h("input", { class: "input", name: "api_key", type: "password", autocomplete: "off",
    placeholder: source?.has_key ? `已设置 · 末 4 位 ${source.key_hint || "****"}，留空不变` : "填写密钥（本地模型可留空）" });
  const listId = `ai-models-${Math.random().toString(36).slice(2, 8)}`;
  const modelList = h("datalist", { id: listId });
  const model = h("input", { class: "input", name: "model", value: cur.model, required: true, list: listId, placeholder: "模型名，可点「获取模型」" });
  const thinking = h("select", { class: "input", name: "thinking" },
    levels.map((l) => h("option", { value: l.value, selected: l.value === cur.thinking }, l.label)));
  const result = h("div", { class: "ai-test-result", "aria-live": "polite" });
  const saveBtn = h("button", { type: "submit", class: "btn btn-primary" }, "保存");
  const modelsBtn = h("button", { type: "button", class: "btn btn-outline btn-sm", onclick: loadModels }, "获取模型");
  const testBtn = h("button", { type: "button", class: "btn btn-outline", onclick: runTest }, "测试连接");
  const removeBtn = api.remove && source
    ? h("button", { type: "button", class: "btn btn-ghost", onclick: remove }, "删除我的来源") : null;

  provider.addEventListener("change", () => {
    const p = presets.find((x) => x.id === provider.value);
    if (p && p.base_url) baseUrl.value = p.base_url;
    else if (p) baseUrl.value = "";
  });

  const values = () => ({ provider: provider.value, base_url: baseUrl.value.trim(), model: model.value.trim(),
    thinking: thinking.value, api_key: apiKey.value.trim() });

  async function busy(btn, fn) {
    btn.disabled = true;
    try { await fn(); } catch (err) { toastError(err); } finally { btn.disabled = false; }
  }

  function loadModels() {
    if (!provider.value || !baseUrl.value.trim()) { toast("请先选厂商并填地址", "warning"); return; }
    return busy(modelsBtn, async () => {
      const data = await api.models(values());
      mount(modelList, data.models.map((m) => h("option", { value: m })));
      toast(data.models.length ? `拿到 ${data.models.length} 个模型，在「模型」框里选` : "这个服务没有返回模型，请手动填写", "success");
      if (!model.value && data.models.length) model.value = data.models[0];
      model.focus();
    });
  }

  function runTest() {
    if (!form.reportValidity()) return;
    mount(result, h("p", { class: "hint" }, "正在测试，最多半分钟…"));
    return busy(testBtn, async () => {
      const data = await api.test(values());
      mount(result, h("ul", { class: "ai-steps" }, data.steps.map((s) =>
        h("li", { class: s.ok ? "ok" : "bad" }, h("strong", null, `${s.ok ? "✓" : "✗"} ${s.name}`), " ", s.message))),
      h("p", { class: "hint" }, data.ok ? "测试通过。" + (source ? "" : "记得点「保存」。") : "没通过，按上面的提示改一下再试。"));
    });
  }

  function remove() {
    return busy(removeBtn, async () => {
      await api.remove();
      toast("已删除你的 AI 来源", "success");
      onSaved?.(null);
    });
  }

  const form = h("form", { class: "ai-source-form", onsubmit: (e) => {
    e.preventDefault();
    busy(saveBtn, async () => {
      const saved = await api.save(values());
      apiKey.value = "";
      toast("已保存", "success");
      onSaved?.(saved);
    });
  } },
  keyReady === false ? h("div", { class: "alert alert-warning" }, "服务器还没有配置 AI 主密钥，暂时不能保存密钥。请联系管理员。") : null,
  h("div", { class: "form-grid" },
    h("label", { class: "field" }, h("span", null, "厂商"), provider),
    h("label", { class: "field field-wide" }, h("span", null, "地址"), baseUrl),
    h("label", { class: "field field-wide" }, h("span", null, "密钥"), apiKey),
    h("label", { class: "field field-wide" }, h("span", null, "模型"),
      h("div", { class: "ai-model-row" }, model, modelsBtn), modelList),
    h("label", { class: "field" }, h("span", null, "思考档位"), thinking)),
  source?.thinking_used && source.thinking_used !== source.thinking
    ? h("p", { class: "hint" }, `上次实际用的档位：${levels.find((l) => l.value === source.thinking_used)?.label || source.thinking_used}（模型不支持所选档位，已自动换档）`)
    : null,
  h("p", { class: "hint" }, "思考档位越高回答越慢、越费钱；「自动」交给厂商默认。模型不支持所选档位时会自动换档，并在这里说明实际用的档位。"),
  h("div", { class: "actions" }, saveBtn, testBtn, removeBtn),
  result);
  return form;
}
