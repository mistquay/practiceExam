import { h, mount } from "./dom.js";
import { SPECIALTY_GROUPS } from "../state/profile.js";

export function outsourcingPicker(options, saved, onChange) {
  const roles = [...new Set(options.map((s) => s.role).filter(Boolean))];
  let role = roles.includes(saved?.role) ? saved.role : null;
  const initial = saved?.subject_names ?? ["隐患题库"];
  const selected = new Set(options.filter((s) => initial.includes(s.name)).map((s) => s.name));
  const specialties = h("div", { class: "step" });
  const roleButtons = roles.map((name) => h("button", {
    type: "button", class: "choice", "aria-pressed": String(name === role), onclick: () => pickRole(name),
  }, h("b", null, name)));

  function pickRole(name) {
    if (name === role) return;
    role = name;
    for (const s of options) if (s.role) selected.delete(s.name);
    roleButtons.forEach((button, i) => button.setAttribute("aria-pressed", String(roles[i] === role)));
    drawSpecialties(true);
    onChange();
  }

  function checkbox(subject, afterChange) {
    const { name, total } = subject;
    const title = subject.role ? name.slice(subject.role.length + 1) : name;
    const input = h("input", { type: "checkbox", checked: selected.has(name), onchange: () => {
      if (input.checked) selected.add(name);
      else selected.delete(name);
      afterChange?.();
      onChange();
    } });
    return h("label", { class: "scope-option" }, input,
      h("span", null, title, name === "隐患题库" && h("small", { class: "tag accent" }, "各专业必看")),
      h("small", { class: "num" }, `${total} 题`));
  }

  function group(title, items) {
    const toggle = h("input", { type: "checkbox", onchange: () => {
      for (const item of items) {
        if (toggle.checked) selected.add(item.name);
        else selected.delete(item.name);
      }
      choices.querySelectorAll("input").forEach((input) => { input.checked = toggle.checked; });
      onChange();
    } });
    function sync() {
      const n = items.filter((s) => selected.has(s.name)).length;
      toggle.checked = n === items.length;
      toggle.indeterminate = n > 0 && !toggle.checked;
    }
    const choices = h("div", { class: "scope-options" }, items.map((s) => checkbox(s, sync)));
    sync();
    return h("div", { class: "scope-group", role: "group", "aria-label": title },
      h("label", { class: "scope-toggle" }, toggle, title), choices);
  }

  function drawSpecialties(changed = false) {
    specialties.hidden = !role;
    if (!role) return;
    const items = options.filter((s) => s.role === role);
    if (changed && items.length === 1) selected.add(items[0].name);
    const groups = [];
    let rest = items;
    for (const title of SPECIALTY_GROUPS) {
      const prefix = `${role}-${title}`;
      const members = rest.filter((s) => s.name.startsWith(prefix));
      if (members.length) groups.push(group(title, members));
      rest = rest.filter((s) => !s.name.startsWith(prefix));
    }
    mount(specialties, h("h2", null, "专业（可多选）"), groups,
      h("div", { class: "scope-options" }, rest.map((s) => checkbox(s))));
  }

  const element = h("div", null,
    h("div", { class: "step" }, h("h2", null, "岗位"),
      h("div", { class: "choice-grid scope-roles", role: "group", "aria-label": "岗位" }, roleButtons)),
    specialties,
    h("div", { class: "step" }, h("h2", null, "公共题库"),
      h("div", { class: "scope-options scope-common" }, options.filter((s) => !s.role).map((s) => checkbox(s)))));
  drawSpecialties();
  return {
    element,
    value: () => role && selected.size ? { outsourcing_role: role, subject_names: [...selected] } : null,
  };
}
