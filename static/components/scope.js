// 原安规按人员与子专业取题，外包方向和题库组合共用按科目取题的路径。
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
  if (p?.outsourcing?.active) {
    const subjectIds = p.outsourcing.subject_ids;
    return subjectIds.length ? { bankId: data.bank_id, subjectIds, outsourcing: true } : null;
  }
  return p ? { bankId: data.bank_id, mine: true, person: p.person_category, specialty: p.specialty_code } : null;
}

/** 外包科目沿用档案中的分类顺序，隐患在前，巡检在后。 */
export function scopeSubjects(catalog) {
  const mine = catalog.subjects.filter((s) => s.in_scope);
  const external = catalog.profile?.outsourcing;
  if (!external?.active) return mine;
  const byId = new Map(mine.map((s) => [s.id, s]));
  return external.subject_ids.map((id) => byId.get(id));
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

/** 练收藏（favorite）或写过笔记（noted）的题：全部（单次上限 200 道），随机顺序，与错题本的练习一致 */
export const savedPracticePath = (bankId, source, qtypes = []) =>
  practicePath({ bankId }, { source, order: "random", count: 200, qtypes });

/** 模拟考试链接：按所选题库文件组卷时带上文件 */
export function mockPath(scope) {
  const q = new URLSearchParams();
  (scope?.subjectIds || []).forEach((id) => q.append("subject_ids", String(id)));
  const s = q.toString();
  return s ? `/mock?${s}` : "/mock";
}
