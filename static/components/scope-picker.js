import { h } from "./dom.js";
import { tagPicker } from "./tag-picker.js";
import { getScope, saveScope } from "../state/selection.js";

// 高级筛选的自由选题范围：人员标签、专业标签、来源文件、题目标签自由组合。
export function scopePicker({ bankId, kind, dim, facets, onChange }) {
  const saved = getScope(bankId, kind);
  const person = h("select", { class: "input", "aria-label": "人员题库", onchange: changed },
    h("option", { value: "" }, "全部人员题库"),
    (dim.person_categories || []).filter(p => p.question_count > 0).map(p => h("option", { value: p.code }, p.name)));
  const specialties = tagPicker(facets.specialties || [], changed, { title: "专业", empty: "全部专业（点击多选）" });
  const files = tagPicker(facets.sources.map(s => ({ code: String(s.id), name: `${s.rel_path}${s.sheet ? ` · ${s.sheet}` : ""}（${s.question_count}题）` })), changed,
    { title: "题目来源", empty: "全部来源（点击多选）", search: true, summaryLimit: 2 });
  const tags = tagPicker(facets.tags, changed);
  const field = (title, control) => h("div", { class: "field" }, h("span", null, title), control);
  const element = h("div", { class: "form" },
    h("div", { class: "form-grid" }, field("人员题库", person), field("专业", specialties)),
    field("题目来源", files), field("题目标签", tags));
  person.value = saved.person_category || "";
  specialties.value = saved.specialty_codes || [];
  files.value = (saved.source_file_ids || []).map(String);
  tags.value = saved.tags || [];
  function value() {
    return { scope_mode: "custom", person_category: person.value || null, specialty_codes: specialties.value,
      source_file_ids: files.value.map(Number), tags: tags.value };
  }
  function changed() {
    saveScope(bankId, kind, value());
    onChange();
  }
  return { element, value,
    reset() { person.value = ""; specialties.value = []; files.value = []; tags.value = []; changed(); } };
}
