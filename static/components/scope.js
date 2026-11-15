// 练习范围 → 练习页链接 / 接口参数。范围有两种：按大纲（syllabus）或按科目（subjectIds，可带人员版本）。
// scope: { bankId, syllabus?: boolean, person?, elective?, subjectIds?: number[] }

/** 接口参数（/api/practice/filters、/api/self-tests/*） */
export function scopeParams(scope) {
  return {
    bank_id: Number(scope.bankId),
    scope_mode: scope.syllabus ? "syllabus" : "custom",
    person_category: scope.person || null,
    elective_subject_id: scope.syllabus ? scope.elective ?? null : null,
    subject_ids: scope.subjectIds || [],
  };
}

/** 当前「我的方向」对应的大纲范围；未设置方向时返回 null */
export function syllabusScope(data) {
  const p = data?.profile;
  return p ? { bankId: data.bank_id, syllabus: true, person: p.person_category, elective: p.elective_subject_id } : null;
}

/** 练习页链接：/practice?bank=…；options: source / order / count / qtypes / tags */
export function practicePath(scope, { source = "all", order = "sequence", count = 20, qtypes = [], tags = [] } = {}) {
  const q = new URLSearchParams({ bank: String(scope.bankId), source, order, count: String(count) });
  if (scope.syllabus) q.set("scope_mode", "syllabus");
  if (scope.person) q.set("person", scope.person);
  if (scope.syllabus && scope.elective != null) q.set("elective", String(scope.elective));
  (scope.subjectIds || []).forEach((id) => q.append("subject_ids", String(id)));
  qtypes.forEach((t) => q.append("qtypes", t));
  tags.forEach((t) => q.append("tags", t));
  return `/practice?${q}`;
}

/** 模拟考试链接：按科目组卷时带上科目与人员版本 */
export function mockPath(scope) {
  const q = new URLSearchParams();
  if (scope?.person) q.set("person", scope.person);
  (scope?.subjectIds || []).forEach((id) => q.append("subject_ids", String(id)));
  const s = q.toString();
  return s ? `/mock?${s}` : "/mock";
}
