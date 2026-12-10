// 个人记录：错题本、练习记录（仅本人，服务端持久化）
import { get, del } from "./http.js";
import { invalidateCache } from "../state/cache.js";

export const listWrong = (bankId) => get("/api/records/wrong", { bank_id: bankId });

export const removeWrong = async (stableId) => {
  const res = await del(`/api/records/wrong/${encodeURIComponent(stableId)}`);
  invalidateCache("catalog:");
  invalidateCache("overview:");
  return res;
};

export const clearWrong = async () => {
  const res = await del("/api/records/wrong");
  invalidateCache("catalog:");
  invalidateCache("overview:");
  return res;
};

export const listPracticeRecords = ({ limit, offset }) =>
  get("/api/records/practice", { limit, offset });
