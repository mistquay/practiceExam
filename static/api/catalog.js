// 科目目录、学习概况与「我的方向」（人员类别 + 专业自选）
import { get, put } from "./http.js";

export const getCatalog = (bankId) => get("/api/catalog", { bank_id: bankId });
export const getOverview = (bankId) => get("/api/me/overview", { bank_id: bankId });
export const getProfile = (bankId) => get("/api/me/profile", { bank_id: bankId });
export const saveProfile = ({ bankId, personCategory, electiveSubjectId }) =>
  put("/api/me/profile", { bank_id: bankId, person_category: personCategory,
    elective_subject_id: electiveSubjectId ?? null });
