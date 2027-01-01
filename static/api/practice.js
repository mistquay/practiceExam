// 练习接口（练习专用 DTO：可含参考答案与解析，与考试接口完全隔离）
import { get, post, listOf } from "./http.js";
import { invalidateCache } from "../state/cache.js";

/**
 * @param {object} p bankId / personCategory / specialtyCode / qtypes / count / order / source（兼容 qtype）
 */
export async function fetchPracticeQuestions(p) {
  const data = await get("/api/practice/questions", {
    bank_id: p.bankId,
    person_category: p.personCategory,
    specialty_code: p.specialtyCode,
    specialty_codes: p.specialtyCodes,
    scope_mode: p.scopeMode,
    qtype: p.qtype,
    qtypes: p.qtypes,
    count: p.count,
    order: p.order,
    source: p.source,
    tags: p.tags,
    source_file_ids: p.sourceFileIds,
    subject_ids: p.subjectIds,
  });
  return listOf(data, "questions");
}

/** 看题模式：按顺序分批取题（含答案、解析、原因说明），只读，不写练习记录 */
export const fetchStudyPage = async (params) => listOf(await get("/api/practice/questions", { ...params, study: true }), "questions");

export const fetchPracticeFilters = (params) => get("/api/practice/filters", params);

/** 服务端判分并写入练习记录 / 错题本。 */
export const submitPractice = async ({ bankId, stableId, userAnswer }) => {
  const res = await post("/api/practice/submit", { bank_id: bankId, stable_id: stableId, user_answer: userAnswer });
  invalidateCache("catalog:");
  invalidateCache("overview:");
  return res;
};
