import { getUser } from "./session.js";
import { cachedProfile } from "./profile.js";

function key() {
  // 原安规沿用旧键。切换岗位、专业后再开始练习，也能切回原选集续练。
  const base = `practice-draft:${getUser()?.id}`;
  const data = cachedProfile();
  const external = data?.profile?.outsourcing;
  if (!external?.active) return base;
  return `${base}:${data.bank_id}:${external.role}:${[...external.subject_names].sort().join(",")}`;
}

export function loadPracticeDraft() {
  try {
    const value = JSON.parse(localStorage.getItem(key()) || "null");
    return value && Array.isArray(value.ids) && value.ids.length ? value : null;
  } catch { return null; }
}
export function savePracticeDraft(value) {
  try { localStorage.setItem(key(), JSON.stringify(value)); } catch { /* 仍可正常练习 */ }
}
export function clearPracticeDraft() {
  try { localStorage.removeItem(key()); } catch { /* 存储不可用 */ }
}
