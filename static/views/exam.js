// 考试视图：整卷作答 → 交卷 → 成绩。
// 约束：只使用考试 DTO（题干 / 选项 / 分值），不持有、不渲染任何判分依据；
// 计时只认服务端 deadline_at + server_now，断线重连不重置剩余时间；判分完全在服务端。
import { renderSelfReview, revealKey } from "./self-test-review.js";
import { whyNode } from "../components/question-explain.js";
import { getAttempt, submitExam, setMark } from "../api/exam.js";
import { loadDraft, saveDraft, clearDraft } from "../state/exam-draft.js";
import { invalidateCache } from "../state/cache.js";
import { h, mount, loading, errorBox, empty, scrollToEl } from "../components/dom.js";
import { renderQuestionCard, readChoice, lockCard, markCard } from "../components/question-card.js";
import { renderNav, updateNavItem } from "../components/question-nav.js";
import { createCountdown, fmtRemaining } from "../components/countdown.js";
import { toast, toastError } from "../components/toast.js";
import { confirmDialog } from "../components/dialog.js";
import { trapDiffNode } from "../components/trap-diff.js";
import { countUp, scoreRing } from "../components/motion.js";
import { noteBox, reloadNotes } from "../components/question-note.js";
import { reloadFavorites } from "../components/favorite.js";
import { askAiButton, refreshAi, withAsk } from "../components/ai-panel.js";
import { onBack } from "../components/back-close.js";

const PAPER_TYPE_NAMES = { mock: "模拟考试", formal: "正式考试", makeup: "补考" };

// 成绩页跟随滚动高亮当前题号；同一时刻只有一个成绩页，离开页面或重绘时断开
let resultObserver = null;
function stopResultNav() {
  resultObserver?.disconnect();
  resultObserver = null;
}

export async function render(view, { params }) {
  const attemptId = params.id;
  mount(view, loading("正在加载试卷…"));
  reloadFavorites();
  let attempt;
  try {
    attempt = await getAttempt(attemptId);
  } catch (err) {
    mount(view, errorBox(err), h("a", { href: "#/history", class: "btn btn-outline" }, "返回考试记录"));
    return;
  }
  if (attempt.status !== "in_progress") {
    renderResult(view, attempt, attempt.questions || [], null);
    return stopResultNav;
  }
  return runPaper(view, attemptId, attempt);
}

const sortedQuestions = (list) =>
  (list || []).slice().sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));

function runPaper(view, attemptId, attempt) {
  const questions = sortedQuestions(attempt.questions);
  const choices = loadDraft(attemptId); // { stable_id: choice }
  const marked = new Set(attempt.marked || []); // 标记为不确定的题，存服务端，刷新 / 重进不丢
  let submitting = false;
  let finished = false;

  const title = attempt.name || PAPER_TYPE_NAMES[attempt.paper_type] || "考试";
  const timerEl = h("span", { class: "timer" }, "--:--:--");
  const countEl = h("span", { class: "hint" });
  const submitBtn = h("button", { class: "btn btn-primary", onclick: () => submit(false) }, "交卷");
  const navEl = h("div", { class: "question-nav" });
  const sheetSumEl = h("p", { class: "hint nav-sum" });
  const statusEl = h("div");
  const paperEl = h("div");
  // 桌面端答题卡吸顶侧栏；窄屏收成底部抽屉，由悬浮「题号」按钮开合（与成绩页同一套）
  const side = h("aside", { class: "card practice-side nav-sheet", id: "exam-nav", "aria-label": "答题卡" },
    h("h2", { class: "card-title" }, "答题卡"), sheetSumEl, navEl);
  const { fab, scrim, toggleSheet } = navSheet(side, "exam-nav");
  // 手机：底部操作栏放「答题卡」和「交卷」（计时条里的交卷、悬浮题号按钮在手机上隐藏）
  const mSumEl = h("small");
  const mSubmitBtn = h("button", { type: "button", class: "btn btn-primary", onclick: () => submit(false) }, "交卷");
  const mBar = h("div", { class: "m-actionbar m-only" },
    h("button", { type: "button", class: "btn btn-outline m-card-btn", "aria-controls": "exam-nav", onclick: () => toggleSheet(true) },
      h("span", null, "答题卡", mSumEl)),
    mSubmitBtn);

  const cards = questions.map((q, i) =>
    renderQuestionCard(q, i, {
      choice: choices[q.stable_id] || "",
      onChange: () => onChoice(i),
    })
  );

  mount(
    view,
    h(
      "div",
      { class: "exam-bar" },
      h("a", { class: "m-only m-exam-back", href: "#/mock", "aria-label": "离开作答页（作答已保存在本机，计时不停）",
        title: "离开作答页（作答已保存在本机，计时不停）" }, h("span", { class: "icon", "data-icon": "back", "aria-hidden": "true" })),
      h("strong", null, title),
      h("span", { role: "timer" }, "剩余 ", timerEl),
      countEl,
      submitBtn
    ),
    attempt.lifesaver_rule ? h("div", { class: "alert alert-warning" }, "本场启用保命题规则：标有「保命题」的题答错或未作答，整卷记 0 分。") : null,
    statusEl,
    h("div", { class: "paper-layout" }, paperEl, side),
    fab,
    scrim,
    mBar
  );
  const markBtns = cards.map((card, i) => {
    const btn = h("button", { type: "button", class: "q-mark", onclick: () => toggleMark(i) });
    paintMark(btn, marked.has(questions[i].stable_id));
    card.querySelector(".q-head-l").append(btn);
    return btn;
  });
  mount(paperEl, cards);

  let filled = questions.reduce((acc, q) => acc + (choices[q.stable_id] ? 1 : 0), 0);
  let draftTimer = null;
  function flushDraft() {
    if (draftTimer !== null) {
      clearTimeout(draftTimer);
      draftTimer = null;
      if (!finished) saveDraft(attemptId, choices);
    }
  }
  function scheduleDraft() {
    clearTimeout(draftTimer);
    draftTimer = setTimeout(() => {
      draftTimer = null;
      if (!finished) saveDraft(attemptId, choices);
    }, 150);
  }

  function onChoice(i) {
    const sid = questions[i].stable_id;
    const had = !!choices[sid];
    const next = readChoice(cards[i]);
    choices[sid] = next;
    const has = !!next;
    if (had !== has) {
      filled += has ? 1 : -1;
      refreshCounts();
      updateNavItem(navEl, i, statusOf(i));
    }
    scheduleDraft();
  }

  function statusOf(i) {
    const sid = questions[i].stable_id;
    return [choices[sid] ? "done" : "", marked.has(sid) ? "marked" : ""].join(" ");
  }

  async function toggleMark(i) {
    const sid = questions[i].stable_id;
    const on = !marked.has(sid);
    markBtns[i].disabled = true;
    try {
      await setMark(attemptId, sid, on);
      if (on) marked.add(sid);
      else marked.delete(sid);
      paintMark(markBtns[i], on);
      updateNavItem(navEl, i, statusOf(i));
      refreshCounts();
    } catch (err) {
      toastError(err);
    } finally {
      markBtns[i].disabled = false;
    }
  }

  function filledCount() {
    return filled;
  }

  function refreshCounts() {
    countEl.textContent = `已作答 ${filled} / ${questions.length}`;
    mSumEl.textContent = `未答 ${questions.length - filled} · 标记 ${marked.size}`;
    sheetSumEl.textContent = `已答 ${filled} · 未答 ${questions.length - filled}${marked.size ? ` · 标记 ${marked.size}` : ""}`;
  }

  function refreshNav() {
    refreshCounts();
    renderNav(navEl, questions.length, {
      statusOf,
      onPick: (i) => {
        toggleSheet(false);
        // 题卡开了 content-visibility: auto，平滑滚动途中题卡逐个渲染、高度变化会停不准，这里直接跳到目标题
        cards[i].scrollIntoView({ behavior: "instant", block: "start" });
        cards[i].querySelector("input, textarea")?.focus({ preventScroll: true });
      },
    });
  }

  const countdown = createCountdown({
    onTick: (ms) => {
      timerEl.textContent = fmtRemaining(ms);
      timerEl.classList.toggle("timer-warning", ms <= 5 * 60 * 1000);
    },
    onExpire: () => {
      toast("考试时间到，正在自动交卷…", "warning");
      submit(true);
    },
  });

  async function resync() {
    if (finished || document.visibilityState === "hidden") return;
    try {
      const latest = await getAttempt(attemptId);
      if (latest.status !== "in_progress") {
        // 服务端已结束本场（例如到时自动交卷）
        finish(latest);
        return;
      }
      countdown.sync(latest.deadline_at, latest.server_now);
    } catch (err) {
      toastError(err);
    }
  }

  async function submit(auto) {
    if (submitting || finished) return;
    if (!auto) {
      const left = questions.length - filledCount();
      const tip = (left > 0 ? `还有 ${left} 题未作答，` : "") + (marked.size ? `${marked.size} 道题标记为不确定，` : "");
      if (!(await confirmDialog({ title: "确认交卷", confirmText: "交卷", message: `${tip}确定交卷吗？交卷后不能修改。` }))) return;
      if (submitting || finished) return; // 弹窗期间可能已到时自动交卷
    }
    submitting = true;
    flushDraft();
    submitBtn.disabled = true;
    mSubmitBtn.disabled = true;
    cards.forEach(lockCard);
    const responses = questions.map((q) => ({ stable_id: q.stable_id, choice: choices[q.stable_id] || "" }));
    try {
      const result = await submitExam(attemptId, responses);
      finish(result);
    } catch (err) {
      if (err.status === 409) {
        toast("本场考试已交卷，不能重复提交；以下为已提交的成绩。", "warning", 6000);
        try {
          finish(await getAttempt(attemptId));
        } catch (e) {
          mount(statusEl, errorBox(e));
        }
        return;
      }
      submitting = false;
      // 网络或服务端错误：保留作答草稿，允许重试（剩余时间仍以服务端为准）
      mount(
        statusEl,
        h(
          "div",
          { class: "alert alert-danger row-between" },
          h("span", null, `交卷失败：${err.message}。作答已保存在本机，可重试。`),
          h("button", { class: "btn btn-primary btn-sm", onclick: () => submit(true) }, "重试交卷")
        )
      );
      if (!auto) {
        submitBtn.disabled = false;
        mSubmitBtn.disabled = false;
        cards.forEach((card) => card.querySelectorAll("input, textarea").forEach((el) => (el.disabled = false)));
      }
    }
  }

  function finish(result) {
    finished = true;
    clearTimeout(draftTimer);
    draftTimer = null;
    countdown.stop();
    clearDraft(attemptId);
    invalidateCache("overview:");
    invalidateCache("catalog:");
    detach();
    // 交卷后直接定位到成绩区，不用再往上翻找分数
    scrollToEl(renderResult(view, result, questions, choices));
  }

  const onVisible = () => resync();
  const onBeforeUnload = (e) => {
    flushDraft();
    if (!finished) e.preventDefault();
  };
  function detach() {
    document.removeEventListener("visibilitychange", onVisible);
    window.removeEventListener("online", onVisible);
    window.removeEventListener("beforeunload", onBeforeUnload);
  }
  document.addEventListener("visibilitychange", onVisible);
  window.addEventListener("online", onVisible);
  window.addEventListener("beforeunload", onBeforeUnload);

  refreshNav();
  try {
    countdown.sync(attempt.deadline_at, attempt.server_now);
  } catch (err) {
    mount(statusEl, errorBox(err));
  }

  return () => {
    flushDraft();
    countdown.stop();
    detach();
    stopResultNav();
  };
}

/** 窄屏题号抽屉：悬浮「题号」按钮 + 遮罩，开合 side（桌面端按钮和遮罩由样式隐藏） */
function navSheet(side, id) {
  const scrim = h("div", { class: "scrim", onclick: () => toggleSheet(false) });
  const fab = h("button", { type: "button", class: "btn btn-primary nav-fab", "aria-controls": id, "aria-expanded": "false",
    onclick: () => toggleSheet(!side.classList.contains("open")) }, "题号");
  let release = () => {};
  function toggleSheet(open) {
    if (side.classList.contains("open") === open) return;
    side.classList.toggle("open", open);
    scrim.classList.toggle("show", open);
    fab.setAttribute("aria-expanded", String(open));
    if (open) release = onBack(() => toggleSheet(false));
    else release();
  }
  return { fab, scrim, toggleSheet };
}

function paintMark(btn, on) {
  btn.classList.toggle("on", on);
  btn.setAttribute("aria-pressed", String(on));
  btn.textContent = on ? "已标记" : "标记";
  btn.title = on ? "取消标记" : "标记为不确定，交卷前回头检查";
}

/** 保命题否决提示：「保命题答错 N 道（第 3、17 题），整卷记 0 分；卷面得分 X」，题号可点击定位到题卡。 */
function lifesaverAlert(res, questions) {
  const wrong = res.lifesaver_wrong || [];
  if (!wrong.length) return null;
  const links = [];
  wrong.forEach((w, k) => {
    if (k) links.push("、");
    const idx = questions.findIndex((q) => q.stable_id === w.stable_id);
    links.push(h("button", {
      type: "button", class: "inline-link",
      onclick: () => { const el = document.getElementById(`question-${idx}`); if (el) scrollToEl(el); },
    }, String(w.seq)));
  });
  return h("div", { class: "alert alert-danger", role: "alert" },
    `保命题答错 ${wrong.length} 道（第 `, ...links, ` 题），整卷记 0 分；卷面得分 ${res.raw_score}`);
}

/** 成绩页：只展示服务端给出的得分 / 对错结论 / 解析，不展示判分依据。 */
function renderResult(view, data, questionsIn, localChoices) {
  refreshAi(); // 交卷后 AI 恢复可用
  const res = data.result || data;
  const questions = sortedQuestions(questionsIn.length ? questionsIn : data.questions);
  const items = res.items || [];
  const itemOf = new Map(items.map((it) => [it.stable_id, it]));
  const choices = localChoices || {};
  (data.responses || res.responses || []).forEach((r) => {
    choices[r.stable_id] = r.choice;
  });

  // 服务端逐题结论：right / pending 之外（答错、未作答）一律按失分展示
  const isLost = (r) => !!r && r !== "right" && r !== "pending";
  const resultOf = (q) => (itemOf.get(q.stable_id) || {}).result;
  const pending = res.pending_count ?? items.filter((it) => it.result === "pending").length;
  const wrongCount = items.filter((it) => isLost(it.result)).length;
  const marked = new Set(data.marked || []);
  let filter = "all"; // all | wrong | marked
  let keyOf = new Map(); // 模拟考试交卷后由自评接口补充，答错题标出正确选项，并给出原因说明

  const passedText = res.passed === true ? "通过" : res.passed === false ? "未通过" : "待定";
  const summary = h(
    "section",
    { class: "card result-summary" },
    h("h1", { class: "card-title" }, data.name || "考试成绩"),
    h(
      "div",
      { class: "score-line" },
      res.score != null
        ? [scoreRing(res.score, res.total_score, res.passed),
          h("span", { class: "score", "data-count": res.score }, res.score), h("span", { class: "hint" }, ` / ${res.total_score ?? "—"} 分`)]
        : h("span", { class: "score score-pending" }, "未出总分"),
      h("span", { class: `badge ${res.passed === true ? "badge-ok" : res.passed === false ? "badge-bad" : ""}` }, passedText)
    ),
    h(
      "p",
      { class: "hint" },
      [res.pass_score != null ? `及格线 ${res.pass_score} 分` : null, items.length ? `错题 ${wrongCount} 道` : null,
        marked.size ? `标记 ${marked.size} 道` : null]
        .filter(Boolean)
        .join(" · ")
    ),
    lifesaverAlert(res, questions),
    pending > 0 ? h("div", { class: "alert alert-warning" }, data.exam_mode === "self_service" ? `待评分：${pending} 道简答题；客观题 ${res.objective_score} / ${res.objective_total} 分。` : `${pending} 道简答题待阅卷。`) : null
  );

  reloadNotes();
  const reviewBox = h("section", { class: "card" });
  const navEl = h("div", { class: "question-nav" });
  let current = 0;
  let pickedAt = 0;
  const listEl = h("div");
  const FILTER_TEXT = { wrong: "只看错题", marked: "只看标记" };
  const filterBtns = Object.entries(FILTER_TEXT).map(([mode, text]) =>
    h("button", { type: "button", class: "btn btn-outline btn-sm", "aria-pressed": "false", disabled: mode === "marked" && !marked.size,
      onclick: () => setFilter(mode) }, text));
  const mFilterBtns = [["all", "全部"], ["wrong", `只看错题 ${wrongCount}`], ["marked", `只看标记 ${marked.size}`]].map(([mode, text]) =>
    h("button", { type: "button", class: "chip", "aria-pressed": String(mode === "all"), disabled: mode === "marked" && !marked.size,
      onclick: () => setFilter(mode, true) }, text));
  function setFilter(mode, exact = false) {
    filter = exact ? mode : filter === mode ? "all" : mode;
    filterBtns.forEach((btn, k) => {
      const m = Object.keys(FILTER_TEXT)[k];
      btn.textContent = filter === m ? "显示全部" : FILTER_TEXT[m];
      btn.setAttribute("aria-pressed", String(filter === m));
    });
    mFilterBtns.forEach((btn, k) => btn.setAttribute("aria-pressed", String(["all", "wrong", "marked"][k] === filter)));
    drawList();
  }
  const shown = (q) => filter === "all" || (filter === "wrong" ? isLost(resultOf(q)) : marked.has(q.stable_id));
  // 桌面端吸顶侧栏；窄屏收成底部抽屉，由悬浮「题号」按钮开合
  const side = h("aside", { class: "card practice-side result-side nav-sheet", id: "result-nav", "aria-label": "题号导航" },
    h("div", { class: "row-between" }, h("h2", { class: "card-title" }, "题号"), h("div", { class: "result-filters" }, filterBtns)), navEl);
  const { fab, scrim, toggleSheet } = navSheet(side, "result-nav");

  function cardFor(q, i) {
    const it = itemOf.get(q.stable_id) || {};
    const card = renderQuestionCard(q, i, { choice: choices[q.stable_id] || "", disabled: true });
    markCard(card, isLost(it.result) ? "wrong" : it.result === "right" || it.result === "pending" ? it.result : null);
    if (marked.has(q.stable_id)) card.querySelector(".q-head-l").append(h("span", { class: "badge badge-warn" }, "已标记"));
    const selfShort = data.exam_mode === "self_service" && q.qtype === "简答题";
    const label = selfShort ? (it.result === "pending" ? "待评分" : it.result === "blank" ? "未作答" : "得分")
      : { right: "得分", wrong: "答错", pending: "待人工阅卷" }[it.result] || (it.result ? "未作答" : "未评分");
    const key = keyOf.get(q.stable_id);
    const context = () => ({ kind: "review", attempt_id: Number(data.id || data.attempt_id), choice: choices[q.stable_id] || "" });
    mount(
      card.querySelector(".question-feedback"),
      withAsk(h("div", null, h("strong", null, `${label}：`), `${it.earned ?? 0} / ${it.score ?? q.score ?? "—"} 分`),
        askAiButton(q.stable_id, context)),
      isLost(it.result) && key?.answer ? revealKey(card, key.answer) : null,
      whyNode(q, key?.why, context),
      it.analysis ? trapDiffNode(it.analysis_diff) : null,
      it.analysis ? h("div", null, h("strong", null, "解析："), it.analysis) : null,
      noteBox(q.stable_id)
    );
    return card;
  }

  function drawList() {
    if (!questions.length) {
      // 服务端未返回卷面时，只列出结果条目
      mount(
        listEl,
        items.length
          ? items
              .filter(shown)
              .map((it) =>
                h(
                  "div",
                  { class: `list-item ${isLost(it.result) ? "is-wrong" : `is-${it.result}`}` },
                  h("span", null, `第 ${it.seq ?? "?"} 题 ${it.stem || ""}`),
                  h("span", null, `${it.earned ?? 0} / ${it.score ?? "—"}`)
                )
              )
          : empty("服务端未返回逐题结果")
      );
      return;
    }
    const cards = questions.map(cardFor);
    const visible = cards.filter((_, i) => shown(questions[i]));
    mount(listEl, visible.length ? visible : empty(filter === "marked" ? "没有标记的题" : "没有错题"));
    renderNav(navEl, questions.length, {
      statusOf,
      onPick: (i) => {
        const el = cards[i];
        if (!el.isConnected) return;
        toggleSheet(false);
        setCurrent(i);
        pickedAt = performance.now();
        scrollToEl(el);
      },
    });
    // 视口 30%~40% 高度这条带内的题卡即「当前题」；点题号后的平滑滚动期间不跟随（页尾的题滚不到这条带）
    stopResultNav();
    resultObserver = new IntersectionObserver((entries) => {
      if (performance.now() - pickedAt < 1200) return;
      entries.forEach((e) => { if (e.isIntersecting) setCurrent(Number(e.target.dataset.index)); });
    }, { rootMargin: "-30% 0px -60% 0px" });
    visible.forEach((el) => resultObserver.observe(el));
  }

  function statusOf(i) {
    const r = resultOf(questions[i]);
    const s = r === "right" ? "is-right" : isLost(r) ? "is-wrong" : r === "pending" ? "done" : "";
    return [s, marked.has(questions[i].stable_id) ? "marked" : "", i === current ? "current" : ""].join(" ");
  }

  function setCurrent(i) {
    if (i === current) return;
    const prev = current;
    current = i;
    updateNavItem(navEl, prev, statusOf(prev));
    updateNavItem(navEl, i, statusOf(i));
  }

  mount(
    view,
    summary,
    data.exam_mode === "self_service" ? reviewBox : null,
    questions.length ? h("div", { class: "m-only m-filter-bar" },
      h("div", { class: "chips", role: "group", "aria-label": "筛选逐题结果" }, mFilterBtns)) : null,
    h(
      "div",
      { class: "paper-layout result-layout" },
      h(
        "section",
        { class: "card" },
        h("h2", { class: "card-title" }, "逐题结果"),
        listEl,
        h(
          "div",
          { class: "actions" },
          h("a", { href: "#/history", class: "btn btn-outline" }, "考试记录"),
          h("a", { href: "#/", class: "btn btn-primary" }, "返回选题")
        )
      ),
      side
    ),
    fab,
    scrim,
    h("div", { class: "m-actionbar m-only" },
      h("button", { type: "button", class: "btn btn-outline", "aria-controls": "result-nav", onclick: () => toggleSheet(true) }, "题号"),
      h("a", { href: "#/", class: "btn btn-primary" }, "返回学习台"))
  );
  drawList();
  countUp(summary);
  if (data.exam_mode === "self_service") renderSelfReview(reviewBox, data.attempt_id || data.id, async () => {
    const latest = await getAttempt(data.attempt_id || data.id);
    renderResult(view, latest, latest.questions || [], null);
  }).then((keys) => {
    keyOf = keys;
    if (keys.size) drawList();
  });
  return summary;
}
