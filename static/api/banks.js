// 题库版本与维度（前端下拉只从这里取值）
import { get, listOf } from "./http.js";
import { getCached } from "../state/cache.js";

export async function listBanks(opts) {
  return getCached("banks:list", async () => listOf(await get("/api/banks"), "banks"), { ttlMs: 60000, ...opts });
}

export const getDimension = (bankId, opts) =>
  getCached(`banks:dim:${bankId}`, () => get(`/api/banks/${encodeURIComponent(bankId)}/dimension`), {
    ttlMs: 60000,
    ...opts,
  });
