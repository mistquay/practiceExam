// 练习视图：逐题作答，服务端判分后即时反馈；答对自动下一题；可看解析。
// 使用练习专用 DTO（/api/practice/*），与考试视图 / 考试 DTO 完全分离。
import { fetchPracticeQuestions, submitPractice } from "../api/practice.js";
import { get } from "../api/http.js";
import { removeWrong } from "../api/records.js";
import { loadPracticeDraft, savePracticeDraft, clearPracticeDraft } from "../state/practice-draft.js";
import { getUser } from "../state/session.js";
import { loadProfile } from "../state/profile.js";
import { h, mount, loading, errorBox, empty, nw } from "../components/dom.js";
import { renderQuestionCard, readChoice, lockCard, markCard, kindOf } from "../components/question-card.js";
import { renderNav, updateNavItem } from "../components/question-nav.js";
import { toast, toastError } from "../components/toast.js";
import { confirmDialog } from "../components/dialog.js";
import { trapDiffNode } from "../components/trap-diff.js";
import { whyNode } from "../components/question-explain.js";
import { noteBox, reloadNotes } from "../components/question-note.js";
import { reloadFavorites } from "../components/favorite.js";
import { askAiButton, withAsk } from "../components/ai-panel.js";
import { wrongPracticePath } from "./wrong-book.js";
import { paintKey } from "./self-test-review.js";
import { onBack } from "../components/back-close.js";
import { mRing } from "../components/home-widgets.js";

const AUTO_NEXT_MS = 1000;
const PLACEHOLDERS = new Set(["\\", "/", "-", "—", "无"]);

export function normAnswer(raw) {
  const text = raw == null ? "" : String(raw).trim();
  if (!text || PLACEHOLDERS.has(text)) return "";
  return text.replace(/[\s,，、;；]+/g, "").toUpperCase();
}

/** 练习端本地即时预判（口径与 app/rules/scoring.py 一致），后端仍异步落库并对账。 */
/** 客观题判分后在选项上标出正确答案（绿）和选错的选项（红），样式与交卷回看一致 */
function paintOutcome(card, outcome) {
  const key = typeof outcome.is_correct === "boolean" ? normAnswer(outcome.correct_answer ?? outcome.answer) : "";
  if (key) paintKey(card, key);
}

function localOutcome(question, choice) {
  const kind = kindOf(question);
  if (kind === "text") {
    return {
      stable_id: question.stable_id,
      is_correct: null,
      graded_result: "pending",
      correct_answer: question.answer,
      answer: question.answer,
      analysis: question.analysis,
      basis: question.basis,
    };
  }
  const expected = normAnswer(question.answer);
  const given = normAnswer(choice);
  if (!expected) return null; // 题库无答案时交由服务端判分
  const eSet = new Set(expected);
  const gSet = new Set(given);
  const ok = !!given && eSet.size === gSet.size && [...eSet].every((c) => gSet.has(c));
  return {
    stable_id: question.stable_id,
    is_correct: ok,
    graded_result: ok ? "right" : "wrong",
    correct_answer: question.answer,
    answer: question.answer,
    analysis: question.analysis,
    basis: question.basis,
  };
}

export async function render(view, { query, navigate }) {
  await loadProfile();
  const saved = query.has("resume") ? loadPracticeDraft() : null;
  const bankId = saved?.bankId || query.get("bank");
  if (!bankId) {
    mount(view, errorBox("缺少选题参数，请从选题页进入"), h("a", { href: "#/", class: "btn btn-outline" }, "返回选题"));
    return;
  }

  mount(view, loading("正在抽题…"));
  reloadNotes();
  reloadFavorites();
  let questions;
  try {
    if (saved) {
      const data = await get("/api/practice/questions", { bank_id: bankId, stable_ids: saved.ids, count: 200 });
      const byId = new Map(data.questions.map(q => [q.stable_id, q]));
      questions = saved.ids.map(id => byId.get(id)).filter(Boolean);
    } else questions = await fetchPracticeQuestions({
      bankId,
      personCategory: query.get("person"),
      specialtyCode: query.get("specialty"),
      specialtyCodes: query.getAll("specialty_codes"),
      scopeMode: query.get("scope_mode"),
      qtype: query.get("qtype"),
      qtypes: query.getAll("qtypes"),
      count: query.get("count"),
      order: query.get("order"),
      source: query.get("source"),
      tags: query.getAll("tags"),
      sourceFileIds: query.getAll("source_file_ids"),
      subjectIds: query.getAll("subject_ids"),
    });
  } catch (err) {
    mount(view, errorBox(err), h("a", { href: "#/", class: "btn btn-outline" }, "返回选题"));
    return;
  }
  if (!questions.length) {
    if (saved) clearPracticeDraft();
    mount(view, empty("没有符合条件的题目（可能已全部练习过，或错题本为空）"), h("a", { href: "#/", class: "btn btn-outline" }, "返回选题"));
    return;
  }

  const fromWrong = saved ? !!saved.fromWrong : query.get("source") === "wrong";
  const againPath = saved ? null : location.hash.replace(/^#/, ""); // 续练没有原始筛选条件，不提供再来一组
  let activeDispose = null;
  let viewDisposed = false;
  function start(qs, { savedDraft = null, title = "练习" } = {}) {
    if (viewDisposed) return;
    if (typeof activeDispose === "function") activeDispose();
    activeDispose = createSession(view, {
      bankId,
      questions: qs,
      navigate,
      saved: savedDraft,
      againPath,
      fromWrong,
      title,
      onReplay: (nextQuestions, nextTitle) => start(nextQuestions, { title: nextTitle }),
    });
  }
  start(questions, { savedDraft: saved });
  return () => {
    viewDisposed = true;
    if (typeof activeDispose === "function") activeDispose();
    activeDispose = null;
  };
}

function createSession(view, { bankId, questions, navigate, saved, againPath, fromWrong, title = "练习", onReplay }) {
  const owner = getUser()?.id;
  let disposed = false;
  // 本次练习的全部状态都在这个闭包里
  const compatible = q => saved?.versions?.[q.stable_id] === q.version_hash;
  const results = questions.map(q => compatible(q) ? saved.results?.[q.stable_id] || null : null);
  const choices = Object.fromEntries(questions.map(q => [q.stable_id, compatible(q) ? saved.choices?.[q.stable_id] || "" : ""]));
  const revealed = questions.map(() => false);
  let index = Math.max(0, questions.findIndex(q => q.stable_id === saved?.currentId));
  let busy = false;
  let autoNextTimer = null;
  // 单选 / 判断「点选即提交」只对指针（鼠标、触屏）生效：键盘方向键在单选组内移动时
  // 同样会触发 change，若也自动提交，键盘用户无法越过中间选项。键盘作答改用「提交本题」。
  let pointerAt = -Infinity;

  const progressEl = h("div", { class: "progress-text" });
  const navEl = h("div", { class: "question-nav" });
  const cardBox = h("div");
  const prevBtn = h("button", { class: "btn btn-outline", onclick: () => go(index - 1) }, "上一题");
  const submitBtn = h("button", { class: "btn btn-primary", onclick: () => submit() }, "提交本题");
  const revealBtn = h("button", { class: "btn btn-outline", onclick: () => reveal() }, "查看解析");
  const nextBtn = h("button", { class: "btn btn-outline", onclick: () => go(index + 1) }, "下一题");
  // 手机：「查看解析」放在选项下面，底部操作栏只留上一题 / 提交本题 / 下一题；题号整张格子收进底部抽屉
  const revealBtnM = h("button", { class: "btn btn-ghost m-only m-reveal", onclick: () => reveal() }, "查看解析");
  const actionsEl = h("div", { class: "actions practice-actions" }, prevBtn, submitBtn, revealBtn, nextBtn);
  const navScrim = h("div", { class: "scrim m-only", onclick: () => toggleNavSheet(false) });
  const navAllBtn = h("button", { type: "button", class: "btn btn-ghost m-only m-nav-all", "aria-expanded": "false",
    onclick: () => toggleNavSheet(true) }, "全部题号");
  let sideEl = null;
  let releaseNav = () => {};
  function toggleNavSheet(open) {
    if (!sideEl || sideEl.classList.contains("m-open") === open) return;
    sideEl.classList.toggle("m-open", open);
    navScrim.classList.toggle("show", open);
    navAllBtn.setAttribute("aria-expanded", String(open));
    if (open) releaseNav = onBack(() => toggleNavSheet(false));
    else releaseNav();
  }
  // 练习错题本时可把当前题手动移出错题本；本次练习里再答错会照常重新进入
  const removedIds = new Set();
  const removeBtn = fromWrong ? h("button", { class: "btn btn-ghost", onclick: () => removeCurrent() }, "移出错题本") : null;

  function persist() {
    if (disposed || getUser()?.id !== owner) return;
    savePracticeDraft({ bankId, fromWrong, ids: questions.map(q => q.stable_id), currentId: questions[index].stable_id,
      versions: Object.fromEntries(questions.map(q => [q.stable_id, q.version_hash])), choices,
      results: Object.fromEntries(questions.map((q, i) => [q.stable_id, results[i]])) });
  }

  const lastKeyEl = h("kbd", null, "D");
  const pickHint = h("span", null, h("kbd", null, "A"), "–", lastKeyEl, " 选择");
  const kbdHint = h("div", { class: "kbd-hint", "aria-hidden": "true" },
    pickHint,
    h("span", null, h("kbd", null, "Enter"), " 提交 / 下一题"),
    h("span", null, h("kbd", null, "←"), " ", h("kbd", null, "→"), " 切换"));
  mount(
    view,
    h("div", { class: "page-head" },
      h("h1", null, title),
      h("div", { class: "actions-inline" }, removeBtn, h("a", { href: "#/", class: "btn btn-ghost" }, "结束练习"))),
    h("div", { class: "practice-layout" },
      h("div", { class: "practice-main" },
        cardBox,
        revealBtnM,
        actionsEl),
      sideEl = h("aside", { class: "card practice-side", "aria-label": "练习进度" },
        h("div", { class: "m-side-head" }, progressEl, navAllBtn), navEl, kbdHint)),
    navScrim
  );
  document.addEventListener("keydown", onKey);

  // 键盘作答：字母/数字选项，Enter 提交或下一题，←/→ 切题。输入框、文本域内不拦截；
  // 焦点在单选框上时把方向键留给浏览器原生的选项切换。选中后不移动焦点，方向键仍用于切题。
  function onKey(e) {
    if (disposed || e.altKey || e.ctrlKey || e.metaKey || e.isComposing) return;
    const t = e.target;
    const typing = t instanceof HTMLTextAreaElement || t.isContentEditable
      || (t instanceof HTMLInputElement && !["radio", "checkbox"].includes(t.type)) || t instanceof HTMLSelectElement;
    if (typing || t.closest?.(".ai-panel")) return;
    const card = cardBox.querySelector(".question-card");
    if (!card) return;
    if (/^[a-hA-H1-8]$/.test(e.key)) {
      const i = /\d/.test(e.key) ? Number(e.key) - 1 : e.key.toUpperCase().charCodeAt(0) - 65;
      const input = card.querySelectorAll(".q-option input")[i];
      if (!input || input.disabled) return;
      e.preventDefault();
      input.checked = input.type === "checkbox" ? !input.checked : true;
      input.dispatchEvent(new Event("change", { bubbles: true }));
    } else if (e.key === "Enter") {
      if (t instanceof HTMLButtonElement || t instanceof HTMLAnchorElement || t.tagName === "SUMMARY") return;
      e.preventDefault();
      if (results[index]) go(index + 1);
      else if (!submitBtn.disabled) submit();
    } else if ((e.key === "ArrowLeft" || e.key === "ArrowRight") && !(t instanceof HTMLInputElement && t.type === "radio")) {
      e.preventDefault();
      go(index + (e.key === "ArrowRight" ? 1 : -1));
    }
  }

  function stats() {
    const done = results.filter(Boolean);
    const graded = done.filter((r) => typeof r.outcome.is_correct === "boolean");
    return { done: done.length, right: graded.filter((r) => r.outcome.is_correct).length, graded: graded.length };
  }

  function navStatus(i) {
    const r = results[i];
    const cls = [i === index ? "current" : ""];
    if (r) cls.push(r.outcome.is_correct === true ? "is-right" : r.outcome.is_correct === false ? "is-wrong" : "done");
    return cls.join(" ");
  }

  function feedbackNodes(question, outcome, choice) {
    const reference = outcome ? outcome.correct_answer ?? outcome.answer : question.answer;
    const analysis = (outcome && outcome.analysis) || question.analysis;
    const basis = (outcome && outcome.basis) || question.basis;
    const diff = (outcome && outcome.analysis_diff) || question.analysis_diff;
    const nodes = [];
    if (outcome) {
      if (outcome.is_correct === true) nodes.push(h("div", { class: "fb-title ok" }, "回答正确"));
      else if (outcome.is_correct === false)
        nodes.push(h("div", { class: "fb-title bad" }, `回答错误。你的选择：${choice || "未作答"}`));
      else nodes.push(h("div", { class: "fb-title" }, "本题不自动判分，请对照参考答案自评"));
    }
    nodes.push(h("div", { class: "fb-key" }, h("strong", null, "参考答案："), reference || (outcome ? "（题库未提供）" : "提交后显示")));
    const context = () => ({ kind: "practice", choice: outcome ? choice : "" });
    nodes.push(whyNode(question, outcome?.why, context));
    if (analysis && diff) nodes.push(trapDiffNode(diff));
    if (analysis) nodes.push(h("div", null, h("strong", null, "解析："), analysis));
    if (basis) nodes.push(h("div", null, h("strong", null, "依据："), basis));
    // 「问 AI」放在反馈框第一行右侧（和回答正确 / 错误同一行；只看解析时和参考答案同一行）
    nodes[0] = withAsk(nodes[0], askAiButton(question.stable_id, context));
    nodes.push(noteBox(question.stable_id));
    return nodes;
  }

  function draw() {
    const question = questions[index];
    const r = results[index];
    const kind = kindOf(question);
    const instant = kind === "single" || kind === "judge";
    const card = renderQuestionCard(question, index, {
      choice: r ? r.choice : choices[question.stable_id],
      disabled: !!r,
      meta: question.specialty_name || question.outline_l2,
      onChange: () => {
        submitBtn.disabled = busy || !readChoice(card);
        if (instant && performance.now() - pointerAt < 1000) submit();
      },
    });
    card.addEventListener("pointerdown", () => {
      pointerAt = performance.now();
    });
    card.addEventListener("input", () => { choices[question.stable_id] = readChoice(card); persist(); });
    card.addEventListener("change", () => { choices[question.stable_id] = readChoice(card); persist(); });
    if (r) {
      markCard(card, r.outcome.is_correct === true ? "right" : r.outcome.is_correct === false ? "wrong" : null);
      paintOutcome(card, r.outcome);
    }
    const feedback = card.querySelector(".question-feedback");
    feedback.tabIndex = -1;
    if (r || revealed[index]) mount(feedback, feedbackNodes(question, r && r.outcome, r && r.choice));
    // 作答区被整体重绘时保住焦点：已判分则聚焦反馈（读屏立即朗读对错），否则聚焦新题首个控件
    const shown = !!(r || revealed[index]);
    const active = document.activeElement;
    const focusWasInCard = cardBox.contains(active) || (shown && (active === submitBtn || active === revealBtn));
    mount(cardBox, card);
    if (focusWasInCard) (shown ? feedback : card.querySelector("input, textarea"))?.focus({ preventScroll: true });

    refreshHeader();
    renderNav(navEl, questions.length, { statusOf: navStatus, onPick: go });
    // 键盘提示按本题选项数显示（A–B / A–E…），简答题不显示
    const optionCount = card.querySelectorAll(".q-option").length;
    pickHint.hidden = !optionCount;
    lastKeyEl.textContent = String.fromCharCode(64 + Math.max(optionCount, 1));

    prevBtn.disabled = index === 0;
    nextBtn.textContent = index === questions.length - 1 ? "完成" : "下一题";
    submitBtn.disabled = !!r || busy || (kind !== "text" && !readChoice(card));
    revealBtn.disabled = !!r || revealed[index];
    revealBtnM.disabled = revealBtn.disabled;
    actionsEl.toggleAttribute("data-answered", !!r);
    centerNav();
    syncRemoveBtn();
    persist();
  }

  function go(i) {
    if (busy || disposed) return;
    clearTimeout(autoNextTimer);
    if (i >= questions.length) {
      finish();
      return;
    }
    if (i < 0) return;
    toggleNavSheet(false);
    index = i;
    draw();
  }

  function reveal() {
    revealed[index] = true;
    draw();
  }

  function syncRemoveBtn() {
    if (!removeBtn) return;
    const gone = removedIds.has(questions[index].stable_id);
    removeBtn.disabled = gone;
    removeBtn.textContent = gone ? "已移出错题本" : "移出错题本";
  }

  async function removeCurrent() {
    const question = questions[index];
    if (!(await confirmDialog({ title: "移出错题本", confirmText: "移出", message: "确定把这道题移出错题本吗？答题记录、笔记不受影响，以后再答错会重新进入错题本。" }))) return;
    try {
      await removeWrong(question.stable_id);
      removedIds.add(question.stable_id);
      toast("已移出错题本", "success");
      if (!disposed) syncRemoveBtn();
    } catch (err) {
      toastError(err);
    }
  }

  // 当前题号居中：手机上题号排成一行横滑，电脑上题号多时题号区上下滚动
  function centerNav() {
    const cur = navEl.children[index];
    if (cur && getComputedStyle(navEl).overflowY === "auto") {
      navEl.scrollTop += cur.getBoundingClientRect().top - navEl.getBoundingClientRect().top - (navEl.clientHeight - cur.offsetHeight) / 2;
    }
    if (cur && navEl.scrollWidth > navEl.clientWidth) navEl.scrollLeft = cur.offsetLeft - navEl.clientWidth / 2 + cur.offsetWidth / 2;
  }

  function refreshHeader() {
    const s = stats();
    mount(progressEl, nw(`第 ${index + 1} / ${questions.length} 题 · 已答 ${s.done} · 答对 ${s.right} / ${s.graded}`)); // 只在「·」处折行
  }

  async function submit() {
    if (busy || results[index]) return;
    const question = questions[index];
    const card = cardBox.querySelector(".question-card");
    const choice = readChoice(card);
    if (!choice && kindOf(question) !== "text") {
      toastError("请先作答再提交");
      return;
    }
    const at = index;
    const optimistic = localOutcome(question, choice);
    if (optimistic) {
      // 乐观即时反馈：0ms 显示对错与解析，不阻塞切题；后台异步入库并在失败时回滚提示。
      results[at] = { choice, outcome: optimistic };
      if (optimistic.is_correct === false) removedIds.delete(question.stable_id);
      choices[question.stable_id] = choice;
      lockCard(card);
      markCard(card, optimistic.is_correct === true ? "right" : optimistic.is_correct === false ? "wrong" : null);
      paintOutcome(card, optimistic);
      const feedback = card.querySelector(".question-feedback");
      feedback.tabIndex = -1;
      mount(feedback, feedbackNodes(question, optimistic, choice));
      submitBtn.disabled = true;
      revealBtn.disabled = true;
      revealBtnM.disabled = true;
      actionsEl.toggleAttribute("data-answered", true);
      refreshHeader();
      updateNavItem(navEl, at, navStatus(at));
      syncRemoveBtn();
      persist();
      if (!disposed && optimistic.is_correct === true && at < questions.length - 1) {
        autoNextTimer = setTimeout(() => {
          if (index === at) go(at + 1);
        }, AUTO_NEXT_MS);
      }
      submitPractice({ bankId, stableId: question.stable_id, userAnswer: choice })
        .then((serverOutcome) => {
          if (disposed) return;
          const prev = results[at]?.outcome;
          results[at] = { choice, outcome: serverOutcome };
          persist();
          if (prev && prev.is_correct !== serverOutcome.is_correct) {
            refreshHeader();
            updateNavItem(navEl, at, navStatus(at));
            if (index === at) draw();
          } else if (index === at) {
            // 原因说明只在提交后由服务端给：补在参考答案后面，不重画题目卡（不影响焦点、笔记和自动下一题）
            const node = whyNode(question, serverOutcome.why, () => ({ kind: "practice", choice }));
            if (node) cardBox.querySelector(".fb-key").after(node);
          }
        })
        .catch((err) => {
          if (disposed) return;
          results[at] = null;
          clearTimeout(autoNextTimer);
          persist();
          refreshHeader();
          updateNavItem(navEl, at, navStatus(at));
          if (index === at) draw();
          toastError(err);
        });
      return;
    }
    busy = true;
    lockCard(card);
    try {
      const outcome = await submitPractice({ bankId, stableId: question.stable_id, userAnswer: choice });
      results[at] = { choice, outcome };
      if (outcome.is_correct === false) removedIds.delete(question.stable_id);
      persist();
      if (!disposed && outcome.is_correct === true && at < questions.length - 1) {
        autoNextTimer = setTimeout(() => {
          if (index === at) go(at + 1);
        }, AUTO_NEXT_MS);
      }
    } catch (err) {
      toastError(err);
    } finally {
      busy = false;
      if (!disposed && index === at) draw();
    }
  }

  function finish() {
    toggleNavSheet(false);
    disposed = true;
    clearTimeout(autoNextTimer);
    document.removeEventListener("keydown", onKey);
    clearPracticeDraft();
    const s = stats();
    const wrongQuestions = questions.filter((_, i) => results[i]?.outcome?.is_correct === false);
    const hasWrong = wrongQuestions.length > 0;
    const summaryText = hasWrong
      ? `共 ${questions.length} 题，已答 ${s.done} 题，答对 ${s.right} / ${s.graded} 题，答错 ${wrongQuestions.length} 题。答错的题已加入错题本。`
      : `共 ${questions.length} 题，已答 ${s.done} 题，答对 ${s.right} / ${s.graded} 题。`;
    const primaryIsAgain = !hasWrong && !!againPath;
    const pct = s.graded ? Math.round(s.right / s.graded * 100) : 0;
    const ring = () => mRing(pct, [["var(--ok)", 1]], s.graded
      ? [h("b", { class: "num", "data-count": pct }, pct, h("small", null, "%")), h("span", null, "正确率")]
      : [h("b", { class: "num" }, "—"), h("span", null, "本次没有可自动判分的题")]);
    // 手机：大圆环 + 汇总，按钮排成列表行（顺序和出现条件与电脑相同）；电脑用下面的卡片
    const row = (text, onclick, icon, strong = false) => h("button", { type: "button", class: `m-row${strong ? " strong" : ""}`, onclick },
      h("span", { class: "m-row-ic", "aria-hidden": "true" }, h("span", { class: "icon", "data-icon": icon })),
      h("span", { class: "m-row-t" }, text), h("span", { class: "icon chev", "data-icon": "chevron", "aria-hidden": "true" }));
    const mobileDone = h("section", { class: "m-only m-done" },
      h("div", { class: "card m-done-card" },
        ring(),
        h("h1", { class: "card-title" }, "本次练习完成"),
        h("p", null, summaryText)),
      h("div", { class: "card m-list" },
        hasWrong ? row(`只练本次错题（${wrongQuestions.length} 题）`, () => onReplay(wrongQuestions.slice(), "练习 · 只练本次错题"), "redo", true) : null,
        row("重练本次题目", () => onReplay(questions.slice(), "练习 · 重练本次题目"), "redo", !hasWrong && !againPath),
        againPath ? row("再练一组", () => navigate(againPath), "play", primaryIsAgain) : null,
        row("练习错题本", () => navigate(wrongPracticePath(String(bankId))), "wrong"),
        row("查看错题本", () => navigate("/wrong"), "records"),
        row("返回学习台", () => navigate("/"), "home")));
    mount(
      view,
      mobileDone,
      h("section", { class: "card practice-done" },
        ring(),
        h("div", null,
          h("h1", null, "本次练习完成"),
          h("p", null, summaryText),
          h("div", { class: "actions" },
            hasWrong
              ? h("button", {
                type: "button",
                class: "btn btn-primary",
                onclick: () => onReplay(wrongQuestions.slice(), "练习 · 只练本次错题"),
              }, `只练本次错题（${wrongQuestions.length} 题）`)
              : null,
            h("button", {
              type: "button",
              class: !hasWrong && !againPath ? "btn btn-primary" : "btn btn-outline",
              onclick: () => onReplay(questions.slice(), "练习 · 重练本次题目"),
            }, "重练本次题目"),
            againPath
              ? h("button", {
                type: "button",
                class: primaryIsAgain ? "btn btn-primary" : "btn btn-outline",
                onclick: () => navigate(againPath),
              }, "再练一组")
              : null),
          h("div", { class: "actions" },
            h("button", { type: "button", class: "btn btn-ghost", onclick: () => navigate(wrongPracticePath(String(bankId))) }, "练习错题本"),
            h("button", { type: "button", class: "btn btn-ghost", onclick: () => navigate("/wrong") }, "查看错题本"),
            h("button", { type: "button", class: "btn btn-ghost", onclick: () => navigate("/") }, "返回学习台"))))
    );
  }

  draw();
  return () => { toggleNavSheet(false); disposed = true; clearTimeout(autoNextTimer); document.removeEventListener("keydown", onKey); };
}
