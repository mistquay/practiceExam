// 会话状态：当前登录账号与角色（模块私有，只读访问）
import * as authApi from "../api/auth.js";

let currentUser = null;
let lastCheckedAt = 0;

export const getUser = () => currentUser;
export const isAdmin = () => !!currentUser && currentUser.role === "admin";
export const sessionAgeMs = () => (currentUser ? Date.now() - lastCheckedAt : Infinity);

let revision = 0;

export async function loadSession() {
  const requestRevision = ++revision;
  currentUser = null;
  lastCheckedAt = 0;
  const user = await authApi.me();
  // 退出、切换账号或更新的请求均使旧响应失效。
  if (requestRevision !== revision) return null;
  currentUser = user;
  lastCheckedAt = Date.now();
  return currentUser;
}

/** 非破坏性后台复验：不清空当前会话，避免普通页切换时闪白。 */
export async function revalidateSession() {
  const requestRevision = ++revision;
  const user = await authApi.me();
  if (requestRevision !== revision) return null;
  currentUser = user;
  lastCheckedAt = Date.now();
  return currentUser;
}

export function setSession(user) {
  revision++;
  currentUser = user || null;
  lastCheckedAt = user ? Date.now() : 0;
}

export function clearSession() {
  revision++;
  currentUser = null;
  lastCheckedAt = 0;
}
