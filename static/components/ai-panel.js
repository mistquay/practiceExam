// AI 答疑面板：右侧面板（窗口放得下时页面向左让位，题号栏照常可见可点；放不下时盖在上面；手机整屏）。
// 入口：各页「问 AI」按钮（askAiButton）和顶栏图标（aiTopButton）。是否显示由 /api/ai/status 决定，
// 考试未交卷时服务器返回 locked，所有入口隐藏、面板关闭；服务器端同样拒绝，换页面也绕不过去。
import * as api from "../api/ai.js";
import { h, mount, fmtDateTime } from "./dom.js";
import { toast, toastError } from "./toast.js";
import { confirmDialog } from "./dialog.js";
import { sourceForm } from "./ai-source.js";
import { mascotAvatar } from "./mascot.js";
import { getUser } from "../state/session.js";
import { onBack } from "./back-close.js";
import { loadProfile } from "../state/profile.js";
import { loadPrefs } from "../state/home-prefs.js";
import { myScope, practicePath } from "./scope.js";

const PANEL_W = 384;
const PUSH_MIN_CONTENT = 740; // 让位后内容区至少这么宽才让位，否则盖在上面

let status = null;
let statusPromise = null;
let panel = null;
let opener = null;
let conv = null; // { id, stable_id, question, messages }
let context = {};
let controller = null;
let streaming = null; // 正在输出的回答
let viewName = "chat";

// ───────────────────────── 状态与入口 ─────────────────────────

const usable = () => !!status && status.visible && !status.locked;

function syncEntries() {
  const show = usable();
  document.querySelectorAll(".ai-ask, .ai-top, .why-ask").forEach((el) => { el.hidden = !show; });
  if (!show && panel?.classList.contains("show")) closeAi();
}

/** 路由切换、交卷后调用：重新取状态并同步所有入口 */
export function refreshAi() {
  statusPromise = api.aiStatus()
    .then((data) => { status = data; syncEntries(); renderHeadSource(); firstHint(); return data; })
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
    topBtn = h("button", { type: "button", class: "ai-top", title: "AI 答疑", "aria-label": "AI 答疑", hidden: true,
      onclick: (e) => { hint?.close(); openAi({ opener: e.currentTarget }); } },
    h("span", { class: "icon", "data-icon": "ai", "aria-hidden": "true" }), h("span", null, "AI 答疑"));
  }
  topBtn.hidden = !usable();
  return topBtn;
}

/** 手机页头入口（≤768px 顶栏不显示，入口放在页头右上）：和顶栏按钮同一套显隐 */
let mobileBtn = null;
export function aiMobileButton() {
  if (!mobileBtn) {
    mobileBtn = h("button", { type: "button", class: "ai-top m-ai", "aria-label": "AI 答疑", hidden: true,
      onclick: (e) => { hint?.close(); openAi({ opener: e.currentTarget }); } },
    h("span", { class: "icon", "data-icon": "ai", "aria-hidden": "true" }), h("span", null, "AI 答疑"));
  }
  mobileBtn.hidden = !usable();
  return mobileBtn;
}

/** 「我的 → AI 设置」：只在开放自带来源时出现，打开面板直接到「我的 AI 来源」 */
export const aiOwnAllowed = () => usable() && !!status?.own_allowed;
export async function openAiSource(from) {
  await openAi({ opener: from });
  if (panel?.classList.contains("show") && status?.ready) showSource();
}

/** 某道题旁边的「问 AI」按钮；getContext 返回 { kind, choice?, attempt_id? } */
export function askAiButton(stableId, getContext) {
  return h("button", { type: "button", class: "btn btn-sm ai-ask", hidden: !usable(),
    onclick: (e) => openAi({ stableId, context: getContext ? getContext() : {}, opener: e.currentTarget }) },
  h("span", { class: "icon", "data-icon": "ai", "aria-hidden": "true" }), "问 AI");
}

/** 每条原因后面的「追问」：打开面板并直接问这一句；和「问 AI」同一套显隐 */
export function whyAskButton(stableId, text, getContext) {
  return h("button", { type: "button", class: "why-ask", title: text, "aria-label": `问 AI：${text}`, hidden: !usable(),
    onclick: (e) => openAi({ stableId, context: getContext(), opener: e.currentTarget, text }) }, "追问");
}

/** 反馈框第一行：左边原有内容（回答正确 / 得分…），右边「问 AI」 */
export function withAsk(first, button) {
  return h("div", { class: "fb-head" }, first || h("span"), button);
}

export const aiVisible = usable;

// 第一次提示：AI 可用后，小插在顶栏入口旁冒一句，每个账号在每个浏览器只出现一次；考试中 usable() 为假，不出现
let hint = null;
function firstHint() {
  const user = getUser();
  const anchor = () => [topBtn, mobileBtn].find((b) => b?.isConnected && b.offsetParent);
  if (!usable() || hint || !user || !anchor()) return;
  const key = `practice-exam:ai-hint:${user.id}`;
  try {
    if (localStorage.getItem(key)) return;
    localStorage.setItem(key, "1");
  } catch { return; }
  const el = h("button", { type: "button", class: "ai-hint", onclick: () => close() },
    mascotAvatar("wait"), h("span", null, "不会的题可以问我"));
  let timer = 0;
  function close() { clearTimeout(timer); el.remove(); }
  hint = { close };
  // 等顶栏的范围胶囊、姓名都画好再定位，入口位置才不会再挪
  timer = setTimeout(() => {
    const at = anchor();
    if (!usable() || !at) return;
    document.body.append(el);
    const r = at.getBoundingClientRect();
    const w = el.offsetWidth;
    const ht = el.offsetHeight;
    if (document.documentElement.dataset.nav === "side" && innerWidth >= 1024) {
      el.style.left = `${r.right + 12}px`; // 左侧导航：放在入口右边
      el.style.top = `${r.top + (r.height - ht) / 2}px`;
    } else {
      const below = r.bottom + 10 + ht < innerHeight;
      el.style.left = `${Math.max(8, Math.min(innerWidth - w - 8, r.left + r.width / 2 - w / 2))}px`;
      el.style.top = `${below ? r.bottom + 10 : r.top - ht - 10}px`;
    }
    timer = setTimeout(close, 6000);
  }, 1000);
}
/** 等状态拿到（首次进页时状态还在路上） */
export const whenAi = () => statusPromise || refreshAi();

// ───────────────────────── 面板框架 ─────────────────────────

const els = {};

function iconBtn(icon, label, onclick, cls = "") {
  return h("button", { type: "button", class: `icon-btn ${cls}`.trim(), title: label, "aria-label": label, onclick },
    h("span", { class: "icon", "data-icon": icon }));
}

function build() {
  els.source = h("span", { class: "ai-source-label" });
  els.body = h("div", { class: "ai-body" });
  els.newBtn = h("button", { type: "button", class: "btn btn-sm ai-new", onclick: newConversation },
    h("span", { class: "icon", "data-icon": "plus", "aria-hidden": "true" }), "新对话");
  els.historyBtn = iconBtn("clock", "以前的对话", () => (viewName === "history" ? showChat() : showHistory()));
  els.gearBtn = iconBtn("gear", "我的 AI 来源", () => (viewName === "source" ? showChat() : showSource()));
  panel = h("aside", { class: "ai-panel", role: "complementary", "aria-label": "AI 答疑", tabindex: "-1" },
    h("div", { class: "ai-head" },
      h("button", { type: "button", class: "btn btn-ghost btn-sm ai-back", onclick: closeAi }, "← 返回题目"),
      h("div", { class: "ai-title" }, h("h2", null, "AI 答疑"), els.source),
      h("div", { class: "ai-head-actions" }, els.newBtn, els.historyBtn, els.gearBtn,
        iconBtn("close", "收起 AI 面板", closeAi, "ai-close"))),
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
  els.source.textContent = status?.model || status?.source || "";
  els.source.title = status?.source ? `${status.source}${status.model ? ` · ${status.model}` : ""}` : "";
  els.gearBtn.hidden = !status?.own_allowed;
}

function pressed(name) {
  els.historyBtn.setAttribute("aria-pressed", String(name === "history"));
  els.gearBtn.setAttribute("aria-pressed", String(name === "source"));
}

export async function openAi({ stableId = null, context: ctx = {}, opener: from = null, conversationId = null, text = "" } = {}) {
  await refreshAi();
  if (!usable()) {
    if (status?.locked) toast("你有一场考试还没交卷，交卷或到时间后才能用 AI", "warning");
    return;
  }
  if (text && controller) { toast("上一个问题还在回答，请稍等", "warning"); return; }
  if (!panel) build();
  opener = from;
  context = ctx || {};
  renderHeadSource();
  if (!panel.classList.contains("show")) releaseBack = onBack(closeAi);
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
  if (text) ask(text);
}

let releaseBack = () => {};
export function closeAi() {
  if (!panel) return;
  if (panel.classList.contains("show")) releaseBack();
  panel.classList.remove("show");
  layout();
  if (opener?.isConnected) opener.focus({ preventScroll: true });
  opener = null;
}

/** 新对话：留在当前题，开一段空的；原来那段留在历史里 */
function newConversation() {
  if (controller) return;
  conv = { id: null, stable_id: conv?.stable_id || null, question: conv?.question || null, messages: [], fresh: true };
  if (!status?.ready) { showSource(); return; }
  showChat();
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

const WEAK_ASK = "分析我的薄弱点";

function quickAsks() {
  const q = conv?.question;
  if (!q) return [WEAK_ASK, "按我的错题出 3 道练习题"];
  const choice = letters(context.choice);
  const answer = letters(q.answer);
  const wrong = choice && answer && [...choice].sort().join("") !== [...answer].sort().join("");
  // 答错时带上本人实际选的项；没答错或没作答时问每个选项
  const mine = q.qtype === "判断题" ? `「${judgeText(q, choice)}」` : ` ${[...choice].join("、")}`;
  return ["讲解这题", wrong ? `我选了${mine}，我为什么会选错？` : "每个选项为什么对、为什么错？",
    "帮我记住这题", "和哪道题容易混？", "依据哪一条？", "出 3 道类似题"];
}

function questionCard(q) {
  const opts = Object.entries(q.options || {});
  return h("details", { class: "ai-question" },
    h("summary", null,
      h("span", { class: "ai-q-stem" }, q.stem),
      h("span", { class: "ai-q-answer" }, q.is_protected ? h("span", { class: "tag weak" }, "保命题") : null,
        "题库答案 ", h("b", null, q.qtype === "判断题" ? judgeText(q, q.answer) : q.answer))),
    opts.length && q.qtype !== "判断题"
      ? h("ol", { class: "ai-q-opts" }, opts.map(([k, v]) => h("li", { class: String(q.answer).includes(k) ? "right" : null }, h("b", null, k), " ", v)))
      : null);
}

function showChat() {
  viewName = "chat";
  pressed("chat");
  const list = h("div", { class: "ai-messages", role: "log", "aria-live": "polite", "aria-relevant": "additions" });
  const input = h("textarea", { class: "ai-input", rows: 1, maxlength: 2000, placeholder: "问这道题或安规相关的问题…", "aria-label": "输入问题" });
  const send = h("button", { type: "submit", class: "ai-send", "aria-label": "发送" }, "发送");
  const left = h("span", { class: "ai-left" }, status?.remaining != null ? `今天还可问 ${status.remaining} 次` : "");
  const chips = h("div", { class: "ai-chips", role: "group", "aria-label": "快捷提问" });
  const grow = () => { input.style.height = "auto"; input.style.height = `${Math.min(input.scrollHeight, 160)}px`; };
  input.addEventListener("input", grow);
  input.addEventListener("keydown", (e) => {
    // 中文输入法选字时的 Enter（isComposing / keyCode 229）不发送；Shift+Enter 换行
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); form.requestSubmit(); }
  });
  const form = h("form", { class: "ai-compose", onsubmit: (e) => {
    e.preventDefault();
    if (controller) controller.abort(); else ask(input.value);
  } },
  h("div", { class: "ai-composer" }, input, send),
  h("div", { class: "ai-meta" }, h("span", null, "AI 解释仅供参考，答案以题库为准"), left));
  els.chat = { list, input, send, left, chips, grow };
  mount(els.body, conv?.question ? questionCard(conv.question) : null, list, chips, form);
  drawMessages();
  input.focus({ preventScroll: true });
}

/** 没提问时：中间几颗大按钮；开始对话后：输入框上方一行可横滑的小按钮 */
function drawStarters() {
  const { list, chips } = els.chat;
  const asks = quickAsks();
  const started = !!conv?.messages?.length;
  chips.hidden = !started;
  mount(chips, started ? asks.map((text) => h("button", { type: "button", class: "chip", onclick: () => ask(text) }, text)) : []);
  if (!started) {
    list.append(h("div", { class: "ai-welcome" },
      mascotAvatar("idle"),
      h("p", { class: "ai-welcome-text" }, conv?.question ? "这道题哪里不明白，直接问我。" : "可以问安规知识，或者你自己的学习情况。"),
      h("div", { class: "ai-starters" }, asks.map((text) => h("button", { type: "button", class: "ai-starter", onclick: () => ask(text) }, text)))));
  }
}

function drawMessages() {
  const { list } = els.chat;
  mount(list, (conv?.messages || []).map(messageNode));
  drawStarters();
  list.scrollTop = list.scrollHeight;
}

function messageNode(m) {
  if (m.role === "user") return h("div", { class: "ai-msg ai-user" }, m.content);
  const node = h("div", { class: "ai-msg ai-bot-row" });
  fillBot(node, m);
  return node;
}

const TOOL_DOING = { search_questions: "正在翻题库…", get_question: "正在取题目原文…", my_wrong_questions: "正在查你的错题…",
  my_progress: "正在看你的学习概况…", my_exam_results: "正在查你的考试成绩…", my_weak_points: "正在分析你的薄弱点…" };

const seconds = (ms) => Math.max(1, Math.round(ms / 1000));

/** 回答区：DOM 只建一次，流式时原地更新（思考折叠条的开合状态不被重建打断） */
function fillBot(node, m) {
  let e = node._e;
  if (!e) {
    const thinkSum = h("summary", null);
    thinkSum.addEventListener("click", () => { m.userToggled = true; });
    e = node._e = {
      avatar: mascotAvatar(m.pending ? "wait" : "idle"),
      status: h("p", { class: "ai-status" }),
      think: h("details", { class: "ai-think" }, thinkSum, h("div", { class: "ai-think-body" })),
      thinkSum,
      thinkPlain: h("p", { class: "ai-status ai-thought" }),
      tools: h("div", { class: "ai-tools" }),
      md: h("div", { class: "ai-md" }),
      go: h("div", { class: "ai-go", role: "group", "aria-label": "去练" }),
      foot: h("div", { class: "ai-foot" }),
    };
    mount(node, e.avatar, h("div", { class: "ai-bot" }, e.status, e.think, e.thinkPlain, e.tools, e.md, e.go, e.foot));
  }
  const waiting = m.pending && !m.content;
  e.avatar.dataset.state = m.pending ? "wait" : "idle";
  // 状态行：跟着实际步骤变
  const sec = seconds(performance.now() - m.startedAt);
  // 有思考内容时由折叠条显示「思考中 N 秒」，状态行只在查资料时出现，不重复
  e.status.hidden = !waiting || (!!m.reasoning && !m.toolDoing);
  if (waiting) e.status.textContent = m.toolDoing || `正在思考 ${sec} 秒`;
  // 思考内容：厂商返回了才出现；思考中自动展开、逐字显示；正文一开始自动收起成「思考了 N 秒」
  e.think.hidden = !m.reasoning;
  e.thinkPlain.hidden = true;
  if (m.reasoning) {
    if (!m.userToggled) e.think.open = waiting;
    e.thinkSum.textContent = m.thinkMs ? `思考了 ${seconds(m.thinkMs)} 秒` : `思考中 ${sec} 秒`;
    e.think.lastChild.textContent = m.reasoning;
  } else if (m.thinkMs && m.content) {
    e.thinkPlain.hidden = false;
    e.thinkPlain.textContent = `思考了 ${seconds(m.thinkMs)} 秒`;
  }
  const tools = m.tools?.length ? m.tools : m.meta?.tools || [];
  mount(e.tools, tools.map((t) => h("p", null, t)));
  node.classList.toggle("is-error", m.status === "error");
  mount(e.md, m.status === "error" ? h("p", null, m.content) : markdown(m.content || "", m.grounding?.unknown || []));
  const go = m.go || m.meta?.go || [];
  mount(e.go, go.map((g) => h("button", { type: "button", class: "btn btn-sm", onclick: () => goPractice(g) },
    h("span", { class: "icon", "data-icon": "play", "aria-hidden": "true" }), h("span", null, "去练：", g.label))));
  e.go.hidden = !go.length;
  const unknown = m.grounding?.unknown || [];
  const foot = [];
  const g = m.grounding?.status;
  if (g === "ok") foot.push(h("span", { class: "ai-g ok" }, "依据来自题库"));
  else if (g === "unverified") foot.push(h("span", { class: "ai-g warn" }, `含题库外的条款号，请核对：${unknown.join("、")}`));
  else if (g === "none" && conv?.stable_id) foot.push(h("span", { class: "ai-g none" }, "题库未提供依据"));
  if (m.status === "partial") foot.push(h("span", { class: "ai-g none" }, "（未完成）"));
  mount(e.foot, foot);
  e.foot.hidden = !foot.length;
}

/** 「去练」：走现有练习流程。题量、顺序按学习台的练习设置；错题本与错题本页的练习一致（随机 50 题） */
async function goPractice(g) {
  try {
    const data = await loadProfile();
    const { order, count } = loadPrefs();
    const bankId = data.bank_id;
    const path = g.type === "wrong" ? practicePath({ bankId }, { source: "wrong", order: "random", count: 50 })
      : g.type === "file" ? practicePath({ bankId, subjectIds: [g.id] }, { order, count })
        : practicePath(myScope(data) || { bankId }, { order, count, qtypes: [g.qtype] });
    closeAi();
    location.hash = path;
  } catch (err) { toastError(err); }
}

async function ask(text) {
  text = String(text || "").trim();
  if (!text || controller) return;
  const { input, send, left, list, grow } = els.chat;
  input.value = "";
  grow();
  conv.messages = conv.messages || [];
  list.querySelector(".ai-welcome")?.remove();
  conv.messages.push({ role: "user", content: text });
  list.append(messageNode({ role: "user", content: text }));
  drawStarters();
  streaming = { role: "assistant", content: "", reasoning: "", tools: [], pending: true, startedAt: performance.now() };
  const m = streaming;
  const node = messageNode(m);
  list.append(node);
  list.scrollTop = list.scrollHeight;
  send.textContent = "停止";
  send.classList.add("is-stop");
  send.setAttribute("aria-label", "停止");
  els.newBtn.disabled = true;
  controller = new AbortController();
  let frame = 0;
  // 先看是不是停在底部再画：最后一次会多出去练按钮，画完再判断就跟不上了
  const paint = () => {
    const nearBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 80;
    fillBot(node, m);
    if (nearBottom) list.scrollTop = list.scrollHeight;
  };
  const repaint = () => {
    if (frame) return;
    frame = requestAnimationFrame(() => { frame = 0; paint(); });
  };
  const ticker = setInterval(() => { if (!m.content) repaint(); }, 1000); // 秒数跳动
  const body = { message: text, context: text === WEAK_ASK ? { kind: "weak" } : context };
  if (conv.id) body.conversation_id = conv.id;
  else if (conv.stable_id) {
    body.stable_id = conv.stable_id;
    if (conv.fresh) body.new_conversation = true;
  }
  try {
    await api.streamChat(body, {
      signal: controller.signal,
      onEvent(name, data) {
        if (name === "start") { conv.id = data.conversation_id; conv.fresh = false; }
        else if (name === "delta") {
          if (!m.content) m.thinkMs = performance.now() - m.startedAt;
          m.content += data.text;
        } else if (name === "reasoning") m.reasoning += data.text;
        else if (name === "tool") m.toolDoing = TOOL_DOING[data.name] || "正在查资料…";
        else if (name === "tool_done") { m.tools.push(data.summary); m.toolDoing = `${data.summary}，正在整理…`; }
        else if (name === "error") m.error = data.message;
        else if (name === "done") {
          m.grounding = data.grounding;
          m.go = data.go;
          m.status = data.status;
          if (data.remaining != null && status) { status.remaining = data.remaining; left.textContent = `今天还可问 ${data.remaining} 次`; }
        }
        repaint();
      },
    });
    if (controller.signal.aborted) m.status = "partial";
  } catch (err) {
    if (err.status === 423) { toast(err.message, "warning"); refreshAi(); }
    m.error = err.message;
    m.status = m.content ? "partial" : "error";
    if (!m.content && err.status && err.status !== 0) conv.messages.pop(); // 服务器没收下这次提问
  } finally {
    clearInterval(ticker);
    cancelAnimationFrame(frame);
    m.pending = false;
    if (m.error && !m.content) { m.status = "error"; m.content = m.error; }
    else if (m.error) toast(m.error, "warning");
    paint();
    conv.messages.push(m);
    streaming = null;
    controller = null;
    send.textContent = "发送";
    send.classList.remove("is-stop");
    send.setAttribute("aria-label", "发送");
    els.newBtn.disabled = false;
    if (els.chat?.input?.isConnected) els.chat.input.focus({ preventScroll: true });
  }
}

// ───────────────────────── 历史对话 ─────────────────────────

const dayOf = (iso) => new Date(iso).toDateString();

async function showHistory() {
  viewName = "history";
  pressed("history");
  const box = h("div", { class: "ai-history" }, h("p", { class: "hint" }, "加载中…"));
  mount(els.body, h("div", { class: "row-between ai-sub-head" }, h("h3", null, "以前的对话"),
    h("button", { type: "button", class: "btn btn-ghost btn-sm", onclick: showChat }, "返回对话")), box);
  try {
    const { conversations } = await api.listConversations();
    if (!conversations.length) { mount(box, h("p", { class: "hint" }, "还没有对话。")); return; }
    const today = new Date().toDateString();
    const groups = [["今天", conversations.filter((c) => dayOf(c.updated_at) === today)],
      ["更早", conversations.filter((c) => dayOf(c.updated_at) !== today)]].filter(([, items]) => items.length);
    mount(box,
      groups.map(([label, items]) => h("section", { class: "ai-conv-group" }, h("h4", null, label),
        h("ul", { class: "ai-conv-list" }, items.map((c) => h("li", { class: conv?.id === c.id ? "current" : null },
          h("button", { type: "button", class: "ai-conv", onclick: async () => {
            try { conv = await api.getConversation(c.id); context = {}; showChat(); } catch (err) { toastError(err); }
          } },
          h("span", { class: "ai-conv-title" }, c.stable_id ? c.title : `（不带题）${c.title}`),
          h("span", { class: "hint" }, `${fmtDateTime(c.updated_at)} · ${c.messages} 条`)),
          iconBtn("trash", `删除对话：${c.title}`, async () => {
            if (!(await confirmDialog({ title: "删除这条对话？", message: "删除后不能恢复。", confirmText: "删除", danger: true }))) return;
            try {
              await api.deleteConversation(c.id);
              if (conv?.id === c.id) conv = { id: null, stable_id: conv.stable_id, question: conv.question, messages: [], fresh: true };
              showHistory();
            } catch (err) { toastError(err); }
          })))))),
      h("button", { type: "button", class: "btn btn-ghost btn-sm ai-clear", onclick: async () => {
        if (!(await confirmDialog({ title: "清空全部对话？", message: "你所有的 AI 对话都会删掉，不能恢复。", confirmText: "清空", danger: true }))) return;
        try {
          await api.clearConversations();
          conv = { id: null, stable_id: conv?.stable_id || null, question: conv?.question || null, messages: [], fresh: true };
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
  pressed("source");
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
