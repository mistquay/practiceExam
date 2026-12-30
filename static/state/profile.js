// 「我的方向」会话内缓存：顶栏方向胶囊、学习台、题库页共用；退出登录时清空。
import * as api from "../api/catalog.js";

let cache = null; // { bank_id, profile, options, outsourcing_options }
let pending = null;
const listeners = new Set();

export function onProfileChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

const emit = () => listeners.forEach((fn) => fn(cache));

export const cachedProfile = () => cache;

export async function loadProfile({ force = false } = {}) {
  if (cache && !force) return cache;
  pending ||= api.getProfile().then((data) => { cache = data; emit(); return data; })
    .finally(() => { pending = null; });
  return pending;
}

export async function saveProfile(selection) {
  const current = await loadProfile();
  const saved = await api.saveProfile({ bank_id: current.bank_id, ...selection });
  return syncProfile(current, saved.profile);
}

/** 目录和练习入口共用同一份方向，避免其他设备修改后题量和选题范围不一致。 */
export function syncProfile(current, profile) {
  if (current === cache && current.profile !== profile) {
    cache = { ...current, profile };
    emit();
  }
  return cache;
}

export function clearProfile() {
  cache = null;
  emit();
}

/** 子专业显示名，如 pd_live →「配电带电」 */
export function specialtyName(data, person, code) {
  const electives = data?.options?.find((o) => o.person_category === person)?.electives || [];
  return electives.find((e) => e.code === code)?.name || "";
}

export const SPECIALTY_GROUPS = ["配电", "输电", "变电"];

export function outsourcingLabel({ role, subject_names }) {
  const specialties = subject_names.filter((n) => n.startsWith(role + "-")).map((n) => n.slice(role.length + 1));
  let items = [];
  for (const group of SPECIALTY_GROUPS) {
    const matches = specialties.filter((n) => n.startsWith(group));
    if (matches.length > 1) items.push(`${group} ${matches.length} 项`);
    else if (matches.length) items.push(matches[0]);
  }
  items.push(...specialties.filter((n) => !SPECIALTY_GROUPS.some((g) => n.startsWith(g))));
  if (items.length > 2) items = [`${specialties.length} 项专业`];
  items.push(...subject_names.filter((n) => !n.startsWith(role + "-")));
  return `外包·${role} · ${items.join(" + ")}`;
}

/** 学习台与顶栏共用的当前范围。 */
export function profileLabel(data = cache) {
  const p = data?.profile;
  if (!p) return "";
  if (p.outsourcing?.active) return outsourcingLabel(p.outsourcing);
  const name = specialtyName(data, p.person_category, p.specialty_code);
  return name ? `${p.person_category} · ${name}` : p.person_category;
}
