// AI 答疑面板：右侧面板（窗口放得下时页面向左让位，题号栏照常可见可点；放不下时盖在上面；手机整屏）。
// 入口：各页「问 AI」按钮（askAiButton）和顶栏图标（aiTopButton）。是否显示由 /api/ai/status 决定，
// 考试未交卷时服务器返回 locked，所有入口隐藏、面板关闭；服务器端同样拒绝，换页面也绕不过去。
import * as api from "../api/ai.js";
import { h, mount, fmtDateTime } from "./dom.js";
import { toast, toastError } from "./toast.js";
import { confirmDialog } from "./dialog.js";
import { sourceForm } from "./ai-source.js";

const PANEL_W = 384;
const PUSH_MIN_CONTENT = 740; // 让位后内容区至少这么宽才让位，否则盖在上面

let status = null;
let statusPromise = null;
let panel = null;
let opener = null;
let conv = null; // { id, stable_id, question, messages }
let context = {};
let controller = null;
let streaming = null; // 正在输出的回答 { content, reasoning, tools, el }
let viewName = "chat";

// ───────────────────────── 状态与入口 ─────────────────────────

const usable = () => !!status && status.visible && !status.locked;

function syncEntries() {
  const show = usable();
  document.querySelectorAll(".ai-ask, .ai-top").forEach((el) => { el.hidden = !show; });
  if (!show && panel?.classList.contains("show")) closeAi();
}

/** 路由切换、交卷后调用：重新取状态并同步所有入口 */
export function refreshAi() {
  statusPromise = api.aiStatus()
    .then((data) => { status = data; syncEntries(); renderHeadSource(); return data; })
    .catch(() => { status = null; syncEntries(); return null; });
  return statusPromise;
}

/** 退出登录、换账号：关面板、清状态 */
export function resetAi() {
  controller?.abort();
  status = null;
  conv = null;
  panel?.remove();
  panel = null;
  document.documentElement.removeAttribute("data-ai-push");
  document.documentElement.removeAttribute("data-ai-open");
}

let topBtn = null;
export function aiTopButton() {
  if (!topBtn) {
    topBtn = h("button", { type: "button", class: "icon-btn ai-top", title: "AI 答疑", "aria-label": "AI 答疑", hidden: true,
      onclick: (e) => openAi({ opener: e.currentTarget }) }, h("span", { class: "icon", "data-icon": "ai" }));
  }
  topBtn.hidden = !usable();
  return topBtn;
}

/** 某道题旁边的「问 AI」按钮；getContext 返回 { kind, choice?, attempt_id? } */
export function askAiButton(stableId, getContext) {
  return h("button", { type: "button", class: "btn btn-ghost btn-sm ai-ask", hidden: !usable(),
    onclick: (e) => openAi({ stableId, context: getContext ? getContext() : {}, opener: e.currentTarget }) },
  h("span", { class: "icon", "data-icon": "ai", "aria-hidden": "true" }), "问 AI");
}

export const aiVisible = usable;
/** 等状态拿到（首次进页时状态还在路上） */
export const whenAi = () => statusPromise || refreshAi();

// ───────────────────────── 面板框架 ─────────────────────────

const els = {};

function build() {
  els.source = h("span", { class: "ai-source-label" });
  els.body = h("div", { class: "ai-body" });
  els.historyBtn = h("button", { type: "button", class: "icon-btn", title: "以前的对话", "aria-label": "以前的对话",
    onclick: () => (viewName === "history" ? showChat() : showHistory()) }, h("span", { class: "icon", "data-icon": "history" }));
  els.gearBtn = h("button", { type: "button", class: "icon-btn", title: "我的 AI 来源", "aria-label": "我的 AI 来源",
    onclick: () => (viewName === "source" ? showChat() : showSource()) }, h("span", { class: "icon", "data-icon": "admin" }));
  panel = h("aside", { class: "ai-panel", role: "complementary", "aria-label": "AI 答疑", tabindex: "-1" },
    h("div", { class: "ai-head" },
      h("button", { type: "button", class: "btn btn-ghost btn-sm ai-back", onclick: closeAi }, "← 返回题目"),
      h("div", { class: "ai-title" }, h("h2", null, "AI 答疑"), els.source),
      h("div", { class: "ai-head-actions" }, els.historyBtn, els.gearBtn,
        h("button", { type: "button", class: "icon-btn ai-close", title: "收起", "aria-label": "收起 AI 面板", onclick: closeAi },
          h("span", { class: "icon", "data-icon": "close" })))),
    els.body);
  panel.addEventListener("keydown", (e) => {
    if (e.key === "Escape") { e.stopPropagation(); closeAi(); }
  });
  document.body.append(panel);
  window.addEventListener("resize", layout);
  new MutationObserver(layout).observe(document.documentElement, { attributes: true, attributeFilter: ["data-nav"] });
}

function layout() {
  if (!panel) return;
  const open = panel.classList.contains("show");
  const root = document.documentElement;
  const w = window.innerWidth;
  const side = root.dataset.nav === "side" && w >= 1024;
  const content = w - PANEL_W - (side ? 300 : 32);
  root.toggleAttribute("data-ai-open", open);
  root.toggleAttribute("data-ai-push", open && w > 768 && content >= PUSH_MIN_CONTENT);
}

function renderHeadSource() {
  if (!els.source) return;
  els.source.textContent = status?.source ? `${status.source}${status.model ? ` · ${status.model}` : ""}` : "";
  els.gearBtn.hidden = !status?.own_allowed;
}

export async function openAi({ stableId = null, context: ctx = {}, opener: from = null, conversationId = null } = {}) {
  await refreshAi();
  if (!usable()) {
    if (status?.locked) toast("你有一场考试还没交卷，交卷或到时间后才能用 AI", "warning");
    return;
  }
  if (!panel) build();
  opener = from;
  context = ctx || {};
  renderHeadSource();
  panel.classList.add("show");
  layout();
  if (!status.ready) { showSource(); return; }
  try {
    if (conversationId) conv = await api.getConversation(conversationId);
    else if (stableId) conv = await api.questionConversation(stableId);
    else if (!conv || conv.stable_id) conv = { id: null, stable_id: null, question: null, messages: [] };
  } catch (err) {
    toastError(err);
    return;
  }
  showChat();
}

export function closeAi() {
  if (!panel) return;
  panel.classList.remove("show");
  layout();
  if (opener?.isConnected) opener.focus({ preventScroll: true });
  opener = null;
}

// ───────────────────────── 对话视图 ─────────────────────────

function judgeText(q, letter) {
  return q?.qtype === "判断题" ? ({ A: "正确", B: "错误" }[letter] || q.options?.[letter] || letter) : letter;
}

/** 作答规整成选项字母（与练习页 normAnswer 同口径：去分隔符、转大写）；不是选项字母时返回空串 */
const letters = (raw) => {
  const text = String(raw || "").replace(/[\s,，、;；]+/g, "").toUpperCase();
  return /^[A-H]+$/.test(text) ? text : "";
};

function quickAsks() {
  const q = conv?.question;
  if (!q) return ["我最近学得怎么样？", "我哪些题错得多？", "按我的错题出 3 道练习题"];
  const asks = ["讲解这题"];
  const choice = letters(context.choice);
  const answer = letters(q.answer);
  // 选了答案里没有的项：问为什么不选它；没有误选、只是漏选：问为什么要选漏掉的那项
  const extra = [...choice].find((c) => !answer.includes(c));
  const missed = [...answer].find((c) => !choice.includes(c));
  if (choice && answer && (extra || missed)) {
    const judge = q.qtype === "判断题";
    asks.push(extra ? (judge ? `为什么不是「${judgeText(q, extra)}」？` : `为什么不选 ${extra}？`) : `为什么要选 ${missed}？`,
      "这题我错在哪？");
  } else {
    asks.push("每个选项为什么对、为什么错？");
  }
  asks.push("依据哪一条？", "出 3 道类似题");
  return asks;
}

function questionCard(q) {
  const opts = Object.entries(q.options || {});
  return h("details", { class: "ai-question" },
    h("summary", null,
      h("span", { class: "ai-q-stem" }, q.stem),
      h("span", { class: "ai-q-answer" }, "题库答案：", h("b", null, q.qtype === "判断题" ? judgeText(q, q.answer) : q.answer))),
    opts.length && q.qtype !== "判断题"
      ? h("ol", { class: "ai-q-opts" }, opts.map(([k, v]) => h("li", { class: String(q.answer).includes(k) ? "right" : null }, h("b", null, k), " ", v)))
      : null,
    q.is_protected ? h("span", { class: "tag weak" }, "保命题") : null);
}

function showChat() {
  viewName = "chat";
  els.historyBtn.setAttribute("aria-pressed", "false");
  els.gearBtn.setAttribute("aria-pressed", "false");
  const list = h("div", { class: "ai-messages", role: "log", "aria-live": "polite", "aria-relevant": "additions" });
  const input = h("textarea", { class: "input ai-input", rows: 2, maxlength: 2000, placeholder: "问这道题或安规相关的问题…", "aria-label": "输入问题" });
  const send = h("button", { type: "submit", class: "btn btn-primary btn-sm" }, "发送");
  const stop = h("button", { type: "button", class: "btn btn-outline btn-sm", hidden: true, onclick: () => controller?.abort() }, "停止");
  const left = h("span", { class: "hint ai-left" }, status?.remaining != null ? `今天还可问 ${status.remaining} 次` : "");
  const chips = h("div", { class: "ai-chips" }, quickAsks().map((text) =>
    h("button", { type: "button", class: "chip", onclick: () => ask(text) }, text)));
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); form.requestSubmit(); }
  });
  const form = h("form", { class: "ai-compose", onsubmit: (e) => { e.preventDefault(); ask(input.value); } },
    input, h("div", { class: "ai-compose-row" }, left, h("div", { class: "actions-inline" }, stop, send)));
  els.chat = { list, input, send, stop, left, chips };
  mount(els.body,
    conv?.question ? questionCard(conv.question) : h("p", { class: "hint ai-noq" }, "没有带题目。可以问安规知识或你自己的学习情况。"),
    h("p", { class: "ai-notice" }, "AI 解释仅供参考，答案以题库为准。"),
    list, chips, form);
  drawMessages();
  input.focus({ preventScroll: true });
}

function drawMessages() {
  const { list } = els.chat;
  mount(list, (conv?.messages || []).map(messageNode));
  if (!conv?.messages?.length) list.append(h("p", { class: "hint ai-empty" }, "点下面的问法，或者自己输入问题。"));
  list.scrollTop = list.scrollHeight;
}

function messageNode(m) {
  if (m.role === "user") return h("div", { class: "ai-msg ai-user" }, m.content);
  const node = h("div", { class: `ai-msg ai-bot${m.status === "error" ? " is-error" : ""}` });
  fillBot(node, m);
  return node;
}

function fillBot(node, m) {
  const unknown = m.grounding?.unknown || [];
  const parts = [];
  if (m.reasoning) {
    parts.push(h("details", { class: "ai-think" }, h("summary", null, "思考过程"), h("div", null, m.reasoning)));
  }
  if (m.tools?.length) parts.push(h("p", { class: "hint ai-tools" }, `查了：${m.tools.join("、")}`));
  if (m.status === "error") parts.push(h("p", null, m.content));
  else parts.push(h("div", { class: "ai-md" }, markdown(m.content || (m.pending ? "…" : ""), unknown)));
  const foot = [];
  const g = m.grounding?.status;
  if (g === "ok") foot.push(h("span", { class: "ai-g ok" }, "依据来自题库"));
  else if (g === "unverified") foot.push(h("span", { class: "ai-g warn" }, `含题库外的条款号，请核对：${unknown.join("、")}`));
  else if (g === "none") foot.push(h("span", { class: "ai-g none" }, "题库未提供依据"));
  if (m.status === "partial") foot.push(h("span", { class: "ai-g none" }, "（未完成）"));
  if (foot.length) parts.push(h("div", { class: "ai-foot" }, foot));
  mount(node, parts);
}

const TOOL_NAMES = { search_questions: "搜题库", get_question: "取题目", my_wrong_questions: "我的错题",
  my_progress: "我的学习概况", my_exam_results: "我的考试成绩" };

async function ask(text) {
  text = String(text || "").trim();
  if (!text || controller) return;
  const { input, send, stop, left, list } = els.chat;
  input.value = "";
  conv.messages = conv.messages || [];
  list.querySelector(".ai-empty")?.remove();
  conv.messages.push({ role: "user", content: text });
  list.append(messageNode({ role: "user", content: text }));
  streaming = { role: "assistant", content: "", reasoning: "", tools: [], pending: true };
  const node = messageNode(streaming);
  list.append(node);
  list.scrollTop = list.scrollHeight;
  send.disabled = true;
  stop.hidden = false;
  controller = new AbortController();
  let frame = 0;
  const repaint = () => {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      fillBot(node, streaming);
      const nearBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 80;
      if (nearBottom) list.scrollTop = list.scrollHeight;
    });
  };
  const body = { message: text, context };
  if (conv.id) body.conversation_id = conv.id;
  else if (conv.stable_id) body.stable_id = conv.stable_id;
  try {
    await api.streamChat(body, {
      signal: controller.signal,
      onEvent(name, data) {
        if (name === "start") conv.id = data.conversation_id;
        else if (name === "delta") streaming.content += data.text;
        else if (name === "reasoning") streaming.reasoning += data.text;
        else if (name === "tool") streaming.tools.push(TOOL_NAMES[data.name] || data.name);
        else if (name === "error") streaming.error = data.message;
        else if (name === "done") {
          streaming.grounding = data.grounding;
          streaming.status = data.status;
          if (data.remaining != null && status) { status.remaining = data.remaining; left.textContent = `今天还可问 ${data.remaining} 次`; }
        }
        repaint();
      },
    });
    if (controller.signal.aborted) streaming.status = "partial";
  } catch (err) {
    if (err.status === 423) { toast(err.message, "warning"); refreshAi(); }
    streaming.error = err.message;
    streaming.status = streaming.content ? "partial" : "error";
    if (!streaming.content && err.status && err.status !== 0) conv.messages.pop(); // 服务器没收下这次提问
  } finally {
    cancelAnimationFrame(frame);
    frame = 0;
    streaming.pending = false;
    if (streaming.error && !streaming.content) { streaming.status = "error"; streaming.content = streaming.error; }
    else if (streaming.error) toast(streaming.error, "warning");
    fillBot(node, streaming);
    node.classList.toggle("is-error", streaming.status === "error");
    conv.messages.push({ ...streaming });
    streaming = null;
    controller = null;
    send.disabled = false;
    stop.hidden = true;
    if (els.chat?.input?.isConnected) els.chat.input.focus({ preventScroll: true });
  }
}

// ───────────────────────── 历史对话 ─────────────────────────

async function showHistory() {
  viewName = "history";
  els.historyBtn.setAttribute("aria-pressed", "true");
  els.gearBtn.setAttribute("aria-pressed", "false");
  const box = h("div", { class: "ai-history" }, h("p", { class: "hint" }, "加载中…"));
  mount(els.body, h("div", { class: "row-between ai-sub-head" }, h("h3", null, "以前的对话"),
    h("button", { type: "button", class: "btn btn-ghost btn-sm", onclick: () => { conv = { id: null, stable_id: null, question: null, messages: [] }; context = {}; showChat(); } }, "新对话")), box);
  try {
    const { conversations } = await api.listConversations();
    if (!conversations.length) { mount(box, h("p", { class: "hint" }, "还没有对话。")); return; }
    mount(box,
      h("ul", { class: "ai-conv-list" }, conversations.map((c) => h("li", null,
        h("button", { type: "button", class: "ai-conv", onclick: async () => {
          try { conv = await api.getConversation(c.id); context = {}; showChat(); } catch (err) { toastError(err); }
        } },
        h("span", { class: "ai-conv-title" }, c.stable_id ? c.title : `（不带题）${c.title}`),
        h("span", { class: "hint" }, `${fmtDateTime(c.updated_at)} · ${c.messages} 条`)),
        h("button", { type: "button", class: "icon-btn", title: "删除这条对话", "aria-label": `删除对话：${c.title}`, onclick: async () => {
          if (!(await confirmDialog({ title: "删除这条对话？", message: "删除后不能恢复。", confirmText: "删除", danger: true }))) return;
          try {
            await api.deleteConversation(c.id);
            if (conv?.id === c.id) conv = conv.stable_id ? { ...conv, id: null, messages: [] } : null;
            showHistory();
          } catch (err) { toastError(err); }
        } }, h("span", { class: "icon", "data-icon": "close" }))))),
      h("button", { type: "button", class: "btn btn-ghost btn-sm ai-clear", onclick: async () => {
        if (!(await confirmDialog({ title: "清空全部对话？", message: "你所有的 AI 对话都会删掉，不能恢复。", confirmText: "清空", danger: true }))) return;
        try {
          await api.clearConversations();
          conv = conv?.stable_id ? { ...conv, id: null, messages: [] } : null;
          showHistory();
        } catch (err) { toastError(err); }
      } }, "清空全部对话"));
  } catch (err) {
    mount(box, h("div", { class: "alert alert-danger" }, err.message));
  }
}

// ───────────────────────── 我的 AI 来源 ─────────────────────────

async function showSource() {
  viewName = "source";
  els.gearBtn.setAttribute("aria-pressed", "true");
  els.historyBtn.setAttribute("aria-pressed", "false");
  const box = h("div", null, h("p", { class: "hint" }, "加载中…"));
  mount(els.body, h("div", { class: "row-between ai-sub-head" }, h("h3", null, "我的 AI 来源"),
    status?.ready ? h("button", { type: "button", class: "btn btn-ghost btn-sm", onclick: showChat }, "返回对话") : null), box);
  if (!status?.own_allowed) {
    mount(box, h("p", { class: "hint" }, "管理员没有开放自带 AI 来源。"));
    return;
  }
  try {
    const data = await api.getMySource();
    const prefer = status.site_ok && data.source
      ? h("div", { class: "seg ai-prefer", role: "group", "aria-label": "默认用哪个" },
        [["全站的", false], ["我自己的", true]].map(([label, own]) => h("button", { type: "button", "aria-pressed": String(status.prefer_own === own),
          onclick: async () => {
            try { await api.setPreferOwn(own); await refreshAi(); showSource(); } catch (err) { toastError(err); }
          } }, label)))
      : null;
    mount(box,
      h("p", { class: "hint" }, "填你自己的 AI 服务，费用记在你自己的账户上，不占全站次数。只能填公网的 https 地址。你的来源出错时不会自动改用全站的。"),
      prefer ? h("div", { class: "field" }, h("span", null, "默认用"), prefer) : null,
      sourceForm({ presets: data.presets, levels: data.levels, source: data.source, keyReady: data.key_ready,
        api: { save: api.saveMySource, models: api.myModels, test: api.testMySource, remove: data.source ? api.deleteMySource : null },
        onSaved: async () => { await refreshAi(); showSource(); } }));
  } catch (err) {
    mount(box, h("div", { class: "alert alert-danger" }, err.message));
  }
}

// ───────────────────────── 简易 Markdown（只建 DOM，不拼 HTML） ─────────────────────────

function inline(text, unknown) {
  const out = [];
  const re = /\*\*([^*]+)\*\*|`([^`]+)`/g;
  let last = 0;
  let m;
  const plain = (s) => {
    if (!unknown.length) { out.push(s); return; }
    const pattern = new RegExp(`(${unknown.map((u) => u.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})`);
    s.split(pattern).forEach((piece, i) => out.push(i % 2 ? h("mark", { class: "ai-unknown" }, piece) : piece));
  };
  while ((m = re.exec(text))) {
    if (m.index > last) plain(text.slice(last, m.index));
    out.push(m[1] ? h("strong", null, m[1]) : h("code", null, m[2]));
    last = re.lastIndex;
  }
  if (last < text.length) plain(text.slice(last));
  return out;
}

function markdown(text, unknown = []) {
  const blocks = [];
  let list = null;
  let para = [];
  const flush = () => {
    if (para.length) blocks.push(h("p", null, para.flatMap((line, i) => (i ? [h("br"), ...inline(line, unknown)] : inline(line, unknown)))));
    para = [];
  };
  for (const raw of String(text).split("\n")) {
    const line = raw.trimEnd();
    const bullet = /^\s*[-*•]\s+(.*)$/.exec(line);
    const numbered = /^\s*(\d+)[.、)]\s+(.*)$/.exec(line);
    if (bullet || numbered) {
      flush();
      const tag = bullet ? "ul" : "ol";
      if (!list || list.tagName.toLowerCase() !== tag) { list = h(tag); blocks.push(list); }
      list.append(h("li", null, inline(bullet ? bullet[1] : numbered[2], unknown)));
      continue;
    }
    list = null;
    if (!line.trim()) { flush(); continue; }
    const head = /^#{1,6}\s+(.*)$/.exec(line);
    if (head) { flush(); blocks.push(h("p", null, h("strong", null, inline(head[1], unknown)))); continue; }
    para.push(line);
  }
  flush();
  return blocks;
}
