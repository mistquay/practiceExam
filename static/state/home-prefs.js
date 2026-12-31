// 学习台练习设置（题型、题量、出题范围、顺序）记在本机；学习台和手机底部「开始」按钮共用。
const PREFS_KEY = "practice-exam:home-practice-prefs";
export const MAX_COUNT = 200;
const QTYPES = ["单选题", "多选题", "判断题", "简答题"];

export function clampCount(val) {
  const n = Math.trunc(Number(val));
  if (!Number.isFinite(n) || n < 1) return 20;
  return Math.min(MAX_COUNT, n);
}

/** scopeTypes：范围内各题型题数；不传时按存下的题型原样返回（手机底部「开始」按钮用） */
export function loadPrefs(scopeTypes) {
  const avail = scopeTypes ? QTYPES.filter((t) => (scopeTypes[t] || 0) > 0) : null;
  try {
    const raw = JSON.parse(localStorage.getItem(PREFS_KEY) || "null");
    if (raw && typeof raw === "object") {
      const stored = Array.isArray(raw.qtypes) ? raw.qtypes : [];
      const picked = avail ? stored.filter((t) => avail.includes(t)) : stored.filter((t) => QTYPES.includes(t));
      return {
        qtypes: avail && picked.length === avail.length ? [] : picked,
        count: clampCount(raw.count),
        order: raw.order === "random" ? "random" : "sequence",
        source: raw.source === "all" ? "all" : "unpracticed",
      };
    }
  } catch { /* 无存储时用默认配置 */ }
  return { qtypes: [], count: 20, order: "sequence", source: "unpracticed" };
}

export function savePrefs(prefs) {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify({
      qtypes: prefs.qtypes,
      count: prefs.count,
      order: prefs.order,
      source: prefs.source,
    }));
  } catch { /* 存储不可用时仅本次生效 */ }
}
