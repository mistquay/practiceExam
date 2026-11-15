// 首次选方向：人员类别 → 专业自选（通用部分 + 一个子专业）。也用于之后「切换方向」。
import { h, mount } from "./dom.js";
import { toastError } from "./toast.js";
import { saveProfile, shortSubject } from "../state/profile.js";

const PERSON_HINT = {
  "重点人员": "必学科目 + 专业自选",
  "一线人员": "必学科目 + 专业自选",
  "专业管理人员": "必学科目 + 专业自选",
  "领导人员": "固定科目，无需选专业",
};

export function renderOnboard(box, { data, onDone, onCancel }) {
  const current = data.profile;
  let person = current?.person_category || null;
  let elective = current?.elective_subject_id ?? null;
  const personBox = h("div", { class: "choice-grid", role: "group", "aria-label": "人员类别" });
  const electiveStep = h("div", { class: "step" });
  const status = h("p", { class: "form-message", role: "alert" });
  const save = h("button", { type: "button", class: "btn btn-primary btn-lg", onclick: submit }, "保存并开始");

  const electivesOf = (p) => data.options.find((o) => o.person_category === p)?.electives || [];

  function choice(pressed, title, sub, onclick) {
    return h("button", { type: "button", class: "choice", "aria-pressed": String(pressed), onclick },
      h("b", null, title), sub ? h("small", null, sub) : null);
  }

  function draw() {
    mount(personBox, data.options.map((o) => choice(o.person_category === person, o.person_category,
      PERSON_HINT[o.person_category] || "", () => {
        if (person !== o.person_category) elective = null;
        person = o.person_category;
        draw();
      })));
    const electives = person ? electivesOf(person) : [];
    electiveStep.hidden = !electives.length;
    if (electives.length) {
      const domains = [...new Set(electives.map((e) => e.domain || "其他"))];
      mount(electiveStep,
        h("h2", null, "2. 选择你的专业"),
        h("p", { class: "hint" }, "同一领域的「通用部分」会自动加入大纲。"),
        domains.map((d) => h("div", { class: "step", style: "margin-top:0.5rem" },
          h("div", { class: "hint" }, d),
          h("div", { class: "choice-grid", role: "group", "aria-label": d },
            electives.filter((e) => (e.domain || "其他") === d).map((e) =>
              choice(e.id === elective, shortSubject(e.name), null, () => { elective = e.id; draw(); }))))));
    }
    save.disabled = !person || (electives.length > 0 && elective == null);
    status.textContent = "";
  }

  async function submit() {
    save.disabled = true;
    try {
      await saveProfile(person, electivesOf(person).length ? elective : null);
      onDone();
    } catch (err) {
      status.textContent = err.message;
      toastError(err);
      save.disabled = false;
    }
  }

  mount(box, h("section", { class: "card onboard", "aria-labelledby": "onboard-title" },
    h("h1", { id: "onboard-title" }, current ? "切换学习方向" : "先选一下你的学习方向"),
    h("p", { class: "hint" }, "系统按公司下发的考试大纲为你整理要学的科目。之后可以随时在右上角切换。"),
    h("div", { class: "step" }, h("h2", null, "1. 你的人员类别"), personBox),
    electiveStep,
    status,
    h("div", { class: "actions" }, save,
      onCancel ? h("button", { type: "button", class: "btn btn-ghost", onclick: onCancel }, "取消") : null)));
  draw();
}
