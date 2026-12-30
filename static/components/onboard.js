// 首次设置与修改范围共用一套选择、预览和保存流程。
import { h, mount } from "./dom.js";
import { toastError } from "./toast.js";
import { saveProfile } from "../state/profile.js";
import { getScopePreview } from "../api/catalog.js";
import { outsourcingPicker } from "./outsourcing-picker.js";

const MAIN = ["重点人员", "一线人员"];
const MAIN_DOMAIN = "配电安规";
const DEFAULT_SPECIALTY = "pd_live";

export function renderOnboard(box, { data, onDone, onCancel }) {
  const current = data.profile;
  const hasExternal = data.outsourcing_options.length > 0;
  let type = current?.outsourcing?.active && hasExternal ? "outsourcing" : "original";
  if (!current && hasExternal) type = null;
  let person = current?.person_category || null;
  let specialty = current?.specialty_code ?? null;
  const electivesOf = (p) => data.options.find((o) => o.person_category === p)?.electives || [];
  const others = data.options.map((o) => o.person_category).filter((p) => !MAIN.includes(p));
  const personBox = h("div", { class: "choice-grid", role: "group", "aria-label": "人员题库" });
  const more = h("details", { class: "more" }, h("summary", null, "更多"));
  const moreBox = h("div", { class: "choice-grid", role: "group", "aria-label": "其他人员题库" });
  more.append(moreBox);
  const specialtyStep = h("div", { class: "step" });
  const original = h("div", null,
    h("div", { class: "step" }, h("h2", null, "人员题库"), personBox, others.length ? more : null), specialtyStep);
  const picker = outsourcingPicker(data.outsourcing_options, current?.outsourcing, refresh);
  const types = h("div", { class: "choice-grid bank-types", role: "group", "aria-label": "题库类型" });
  const summary = h("p", { class: "scope-sum", role: "status", "aria-live": "polite" });
  const status = h("p", { class: "form-message", role: "alert" });
  const save = h("button", { type: "button", class: "btn btn-primary btn-lg", onclick: submit }, "保存");

  if (others.includes(person)) more.open = true;

  function choice(pressed, title, onclick) {
    return h("button", { type: "button", class: "choice", "aria-pressed": String(pressed), onclick }, h("b", null, title));
  }

  function pickPerson(p) {
    person = p;
    const electives = electivesOf(p);
    if (!electives.some((e) => e.code === specialty)) {
      specialty = electives.some((e) => e.code === DEFAULT_SPECIALTY) ? DEFAULT_SPECIALTY : null;
    }
    draw();
  }

  function draw() {
    original.hidden = type !== "original";
    picker.element.hidden = type !== "outsourcing";
    mount(types,
      choice(type === "original", "原安规题库", () => { type = "original"; draw(); }),
      choice(type === "outsourcing", "外包安规题库", () => { type = "outsourcing"; draw(); }));
    if (type !== "original") return refresh();
    mount(personBox, MAIN.map((p) => choice(p === person, p, () => pickPerson(p))));
    mount(moreBox, others.map((p) => choice(p === person, p, () => pickPerson(p))));
    const electives = person ? electivesOf(person) : [];
    specialtyStep.hidden = !electives.length;
    if (electives.length) {
      const domains = [...new Set(electives.map((e) => e.domain))];
      const group = (d) => h("div", { class: "choice-grid", role: "group", "aria-label": d },
        electives.filter((e) => e.domain === d).map((e) => choice(e.code === specialty, e.name, () => { specialty = e.code; draw(); })));
      const rest = domains.filter((d) => d !== MAIN_DOMAIN);
      const restOpen = rest.some((d) => electives.some((e) => e.domain === d && e.code === specialty));
      mount(specialtyStep,
        h("h2", null, "专业"),
        h("p", { class: "hint" }, `${MAIN_DOMAIN}通用部分自动包含，再选 1 个子专业。`),
        domains.includes(MAIN_DOMAIN) ? group(MAIN_DOMAIN) : null,
        rest.length ? h("details", { class: "more", open: restOpen }, h("summary", null, "其它领域"),
          rest.map((d) => h("div", { class: "step" }, h("div", { class: "hint" }, d), group(d)))) : null);
    }
    refresh();
  }

  function selection() {
    if (type === "outsourcing") return picker.value();
    if (!person || (electivesOf(person).length && !specialty)) return null;
    return { person_category: person, specialty_code: specialty };
  }

  function refresh() {
    const value = selection();
    save.disabled = !value;
    status.textContent = "";
    preview(value);
  }

  let request = 0;
  async function preview(value) {
    const id = ++request;
    if (!type) { summary.textContent = "请先选择题库类型。"; return; }
    if (!value) {
      summary.textContent = type === "outsourcing" ? "请选择岗位并至少勾选一项。" : "选好人员题库和专业后，这里会显示你的考试范围。";
      return;
    }
    summary.textContent = "正在统计考试范围…";
    try {
      const s = await getScopePreview({ bank_id: data.bank_id, ...value });
      if (id !== request) return;
      mount(summary, "已选 ", h("b", { class: "num" }, s.file_count), " 个文件 · 去重后共 ",
        h("b", { class: "num" }, s.question_count), " 题");
    } catch (err) { if (id === request) summary.textContent = `范围统计失败：${err.message}`; }
  }

  async function submit() {
    save.disabled = true;
    try {
      await saveProfile(selection());
      onDone();
    } catch (err) {
      status.textContent = err.message;
      toastError(err);
      save.disabled = false;
    }
  }

  mount(box, h("section", { class: "card onboard", "aria-labelledby": "onboard-title" },
    h("h1", { id: "onboard-title" }, current ? "修改我的考试范围" : "设置我的考试范围"),
    hasExternal ? h("div", { class: "step" }, h("h2", null, "题库类型"), types) : null,
    original, picker.element,
    summary,
    status,
    h("div", { class: "actions" }, save,
      onCancel ? h("button", { type: "button", class: "btn btn-ghost", onclick: onCancel }, "取消") : null)));
  draw();
}
