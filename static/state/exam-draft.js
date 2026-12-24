// 考试作答草稿：只保存考生自己的选择，用于断线 / 刷新后恢复。
// 键按 attempt 隔离，交卷、主动退出登录或换账号登录时清除；会话过期（401）不清，重新登录后可继续作答。
// 剩余时间不在本地保存，始终以服务端 deadline 为准。
const PREFIX = "exam-draft:";
const OWNER_KEY = "exam-draft-owner";

export function loadDraft(attemptId) {
  try {
    const raw = localStorage.getItem(PREFIX + attemptId);
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

export function saveDraft(attemptId, choices) {
  try {
    localStorage.setItem(PREFIX + attemptId, JSON.stringify(choices));
  } catch {
    // 存储不可用时仅失去本地恢复能力，不影响作答
  }
}

export function clearDraft(attemptId) {
  localStorage.removeItem(PREFIX + attemptId);
}

export function clearAllDrafts() {
  Object.keys(localStorage)
    .filter((k) => k.startsWith(PREFIX))
    .forEach((k) => localStorage.removeItem(k));
  localStorage.removeItem(OWNER_KEY);
}

/** 登录后调用：本机草稿属于别的账号时先清掉，再记下当前账号 */
export function claimDrafts(userId) {
  try {
    if (localStorage.getItem(OWNER_KEY) !== String(userId)) {
      clearAllDrafts();
      localStorage.setItem(OWNER_KEY, String(userId));
    }
  } catch {
    // 存储不可用时没有草稿可清
  }
}
