// 看题看到第几题：按账号 + 范围（或单个文件、收藏、笔记题库）记在本机，每种题型各记各的。
import { getUser } from "./session.js";

const key = (scope) => ["study-progress", getUser()?.id, scope.bankId, scope.person || "", scope.specialty || "",
  scope.saved || (scope.subjectIds || []).join(",")].join(":");

/** { qtype: 上次选的题型（空为全部）, at: { 题型: 从 0 开始的题序 } } */
export function loadStudy(scope) {
  try {
    return JSON.parse(localStorage.getItem(key(scope)) || "null") || { qtype: "", at: {} };
  } catch { return { qtype: "", at: {} }; }
}
export function saveStudy(scope, value) {
  try { localStorage.setItem(key(scope), JSON.stringify(value)); } catch { /* 仍可正常看题 */ }
}
