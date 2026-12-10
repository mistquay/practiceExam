// 题库文件目录、学习概况、「我的方向」（人员类别 + 子专业）与范围预览
import { get, put } from "./http.js";

export const getCatalog = (bankId) => get("/api/catalog", { bank_id: bankId });
export const getOverview = (bankId) => get("/api/me/overview", { bank_id: bankId });
export const getProfile = (bankId) => get("/api/me/profile", { bank_id: bankId });
export const saveProfile = ({ bankId, personCategory, specialtyCode }) =>
  put("/api/me/profile", { bank_id: bankId, person_category: personCategory, specialty_code: specialtyCode ?? null });
export const getScopePreview = ({ bankId, personCategory, specialtyCode }) =>
  get("/api/me/scope", { bank_id: bankId, person_category: personCategory, specialty_code: specialtyCode });
