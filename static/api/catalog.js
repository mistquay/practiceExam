// 题库文件目录、学习概况、「我的方向」（人员类别 + 子专业）与范围预览
import { get, put } from "./http.js";
import { getCached, invalidateCache } from "../state/cache.js";

export const getCatalog = (bankId, opts) =>
  getCached(`catalog:${bankId ?? ""}`, () => get("/api/catalog", { bank_id: bankId }), { ttlMs: 15000, ...opts });

export const getOverview = (bankId, opts) =>
  getCached(`overview:${bankId ?? ""}`, () => get("/api/me/overview", { bank_id: bankId }), { ttlMs: 15000, ...opts });

export const getProfile = (bankId) => get("/api/me/profile", { bank_id: bankId });

export const saveProfile = async ({ bankId, personCategory, specialtyCode }) => {
  const res = await put("/api/me/profile", {
    bank_id: bankId,
    person_category: personCategory,
    specialty_code: specialtyCode ?? null,
  });
  invalidateCache("catalog:");
  invalidateCache("overview:");
  return res;
};

export const getScopePreview = ({ bankId, personCategory, specialtyCode }) =>
  get("/api/me/scope", { bank_id: bankId, person_category: personCategory, specialty_code: specialtyCode });

export const searchQuestions = ({ q, limit, offset }) => get("/api/questions/search", { q, limit, offset });
