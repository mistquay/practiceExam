// 练习范围 → 练习页链接 / 接口参数。范围有两种：我的考试范围（人员 + 子专业）或所选题库文件（subjectIds）。
// scope: { bankId, mine?: boolean, person?, specialty?, subjectIds?: number[] }

/** 接口参数（/api/practice/filters、/api/self-tests/*） */
export function scopeParams(scope) {
  return {
    bank_id: Number(scope.bankId),
    scope_mode: scope.mine ? "scope" : "custom",
    person_category: scope.mine ? scope.person : null,
    specialty_code: scope.mine ? scope.specialty ?? null : null,
    subject_ids: scope.subjectIds || [],
  };
}

/** 当前「我的方向」对应的考试范围；未设置方向时返回 null */
export function myScope(data) {
  const p = data?.profile;
  return p ? { bankId: data.bank_id, mine: true, person: p.person_category, specialty: p.specialty_code } : null;
}

/** 练习页链接：/practice?bank=…；options: source / order / count / qtypes / tags */
export function practicePath(scope, { source = "all", order = "sequence", count = 20, qtypes = [], tags = [] } = {}) {
  const q = new URLSearchParams({ bank: String(scope.bankId), source, order, count: String(count) });
  if (scope.mine) {
    q.set("scope_mode", "scope");
    q.set("person", scope.person);
    if (scope.specialty) q.set("specialty", scope.specialty);
  }
  (scope.subjectIds || []).forEach((id) => q.append("subject_ids", String(id)));
  qtypes.forEach((t) => q.append("qtypes", t));
  tags.forEach((t) => q.append("tags", t));
  return `/practice?${q}`;
}

/** 模拟考试链接：按所选题库文件组卷时带上文件 */
export function mockPath(scope) {
  const q = new URLSearchParams();
  (scope?.subjectIds || []).forEach((id) => q.append("subject_ids", String(id)));
  const s = q.toString();
  return s ? `/mock?${s}` : "/mock";
}
