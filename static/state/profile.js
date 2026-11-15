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

export async function saveProfile(personCategory, electiveSubjectId) {
  const current = await loadProfile();
  const saved = await api.saveProfile({ bankId: current.bank_id, personCategory, electiveSubjectId });
  cache = { ...current, profile: saved.profile };
  emit();
  return cache;
}

export function clearProfile() {
  cache = null;
  emit();
}

/** 「一线人员 · 配电带电专业」这样的短标签 */
export function profileLabel(data = cache) {
  const p = data?.profile;
  if (!p) return "";
  const electives = data.options?.find((o) => o.person_category === p.person_category)?.electives || [];
  const e = electives.find((x) => x.id === p.elective_subject_id);
  return e ? `${p.person_category} · ${shortSubject(e.name)}` : p.person_category;
}

/** 「配电安规-配电带电专业」→「配电带电专业」，非专业安规保持原名 */
export function shortSubject(name) {
  const i = name.indexOf("-");
  return i > 0 ? name.slice(i + 1) : name;
}
