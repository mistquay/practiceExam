// 科目掌握度：学习台大纲与题库卡片共用同一套判定。
export const STATE_TEXT = { todo: "未开始", doing: "练习中", finished: "已练完", done: "已掌握", weak: "需加强" };

/** n = 本人员版本题数；p = { practiced, correct }（按每题最近一次作答） */
export function subjectProgress(n, p) {
  const practiced = Math.min(p.practiced || 0, n);
  const correct = p.correct || 0;
  return { n, practiced, correct, accuracy: practiced ? Math.round(correct / practiced * 100) : 0 };
}

/** todo / weak（正确率 < 70%）/ done（全部练过且正确率 ≥ 85%）/ finished（练完未达标）/ doing */
export function progressState(r) {
  if (!r.practiced) return "todo";
  if (r.accuracy < 70) return "weak";
  if (r.practiced >= r.n) return r.accuracy >= 85 ? "done" : "finished";
  return "doing";
}
