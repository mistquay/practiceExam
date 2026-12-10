// 「我的方向」会话内缓存：顶栏方向胶囊、学习台、题库页共用；退出登录时清空。
import * as api from "../api/catalog.js";

let cache = null; // { bank_id, profile, options }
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

export async function saveProfile(personCategory, specialtyCode) {
  const current = await loadProfile();
  const saved = await api.saveProfile({ bankId: current.bank_id, personCategory, specialtyCode });
  cache = { ...current, profile: saved.profile };
  emit();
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

/** 「重点人员 · 配电带电」这样的短标签 */
export function profileLabel(data = cache) {
  const p = data?.profile;
  if (!p) return "";
  const name = specialtyName(data, p.person_category, p.specialty_code);
  return name ? `${p.person_category} · ${name}` : p.person_category;
}
