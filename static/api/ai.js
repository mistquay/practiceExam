// AI 答疑接口：用户 /api/ai/*，管理端 /api/admin/ai/*。提问走流式（SSE over fetch）。
import { get, post, put, del, ApiError } from "./http.js";

export const aiStatus = () => get("/api/ai/status");
export const getMySource = () => get("/api/ai/my-source");
export const saveMySource = (form) => put("/api/ai/my-source", form);
export const deleteMySource = () => del("/api/ai/my-source");
export const setPreferOwn = (preferOwn) => put("/api/ai/my-source/prefer", { prefer_own: preferOwn });
export const myModels = (form) => post("/api/ai/my-source/models", form);
export const testMySource = (form) => post("/api/ai/my-source/test", form);

export const listConversations = () => get("/api/ai/conversations");
export const getConversation = (id) => get(`/api/ai/conversations/${id}`);
export const deleteConversation = (id) => del(`/api/ai/conversations/${id}`);
export const clearConversations = () => del("/api/ai/conversations");
export const questionConversation = (stableId) => get(`/api/ai/questions/${encodeURIComponent(stableId)}`);

export const getAdminAi = () => get("/api/admin/ai");
export const saveAdminSettings = (body) => put("/api/admin/ai/settings", body);
export const saveAdminSource = (form) => put("/api/admin/ai/source", form);
export const adminModels = (form) => post("/api/admin/ai/models", form);
export const testAdminSource = (form) => post("/api/admin/ai/test", form);
export const adminUsage = (days = 7) => get("/api/admin/ai/usage", { days });

const SILENCE_MS = 40000; // 服务器每 15 秒发一次心跳；40 秒什么都没收到就当断线

/**
 * 提问并逐条回调事件 onEvent(name, data)。返回时流已结束；断线抛 ApiError(0)。
 * signal 用于「停止」：中止后正常返回，不抛错。
 */
export async function streamChat(body, { signal, onEvent }) {
  let resp;
  try {
    resp = await fetch("/api/ai/chat", {
      method: "POST", credentials: "same-origin", signal,
      headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
      body: JSON.stringify(body),
    });
  } catch (err) {
    if (signal?.aborted) return;
    throw new ApiError(0, "网络连接失败，请检查网络后重试");
  }
  if (!resp.ok) {
    let detail = "";
    try { detail = (await resp.json()).detail; } catch { /* 非 JSON */ }
    throw new ApiError(resp.status, typeof detail === "string" && detail ? detail : `请求失败（${resp.status}）`);
  }
  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  let timer;
  const silence = new Promise((_, reject) => {
    const arm = () => { clearTimeout(timer); timer = setTimeout(() => reject(new ApiError(0, "连接断了，已输出的内容已保存")), SILENCE_MS); };
    arm();
    silence.arm = arm;
  });
  silence.catch(() => {});
  try {
    for (;;) {
      let chunk;
      try {
        chunk = await Promise.race([reader.read(), silence]);
      } catch (err) {
        if (signal?.aborted) return;
        reader.cancel().catch(() => {});
        throw err instanceof ApiError ? err : new ApiError(0, "连接断了，已输出的内容已保存");
      }
      if (chunk.done) break;
      silence.arm?.();
      buf += decoder.decode(chunk.value, { stream: true }).replace(/\r\n/g, "\n");
      let at;
      while ((at = buf.indexOf("\n\n")) >= 0) {
        const block = buf.slice(0, at);
        buf = buf.slice(at + 2);
        let name = "message";
        let data = "";
        for (const line of block.split("\n")) {
          if (line.startsWith("event:")) name = line.slice(6).trim();
          else if (line.startsWith("data:")) data += line.slice(5).trim();
        }
        if (data) onEvent(name, JSON.parse(data));
      }
    }
  } finally {
    clearTimeout(timer);
  }
}
