// 模拟考试：默认按「我的考试范围」一键开考，范围内的标黄必答题每次都会带上；从题库页带来文件时按所选文件组卷。
// 原自由组卷收进「自定义组卷」。
import { post, requestWithMeta } from "../api/http.js";
import { getDimension } from "../api/banks.js";
import { loadProfile, profileLabel } from "../state/profile.js";
import { getOverview } from "../api/catalog.js";
import { examChart, showExamBanner } from "../components/home-widgets.js";
import { invalidateCache } from "../state/cache.js";
import { scopeParams, myScope } from "../components/scope.js";
import { TYPES } from "../components/self-test-counts.js";
import { renderSelfTestPicker } from "./self-test-picker.js";
import { h, mount, loading, errorBox } from "../components/dom.js";
import { toastError } from "../components/toast.js";
import { confirmDialog } from "../components/dialog.js";
import { backCloseDetails } from "../components/back-close.js";

// 第一版试卷口径（README 待确认项 4）：100 题，单选 40 / 多选 30 / 判断 30，60 分钟
const PLAN = { "单选题": 40, "多选题": 30, "判断题": 30, "简答题": 0 };
const DURATION = 60;

export async function render(view, { navigate, query }) {
  mount(view, loading());
  let data;
  try { data = await loadProfile(); } catch (err) { mount(view, errorBox(err)); return; }
  const subjectIds = query.getAll("subject_ids").map(Number).filter(Boolean);
  const warning = "保命题答错或未作答，整卷记 0 分。";
  const scope = subjectIds.length
    ? { bankId: data.bank_id, subjectIds }
    : myScope(data);
  const lifesaver = subjectIds.length ? query.get("lifesaver") !== "0" : !scope?.outsourcing;

  const quick = h("section", { class: "card plan", "aria-labelledby": "mock-title" });
  const custom = backCloseDetails(h("details", { class: "card disclosure", ontoggle: openCustom },
    h("summary", null, "自定义组卷：按人员题库、专业、标签、来源和题型数量自由组卷")));
  // 手机：上方未交卷横幅，下方最近模拟考试和「全部考试记录」（与学习台同一组件和数据；电脑上不显示）
  const mBanner = h("div", { class: "m-only" });
  const mRecent = h("section", { class: "card m-only m-mock-recent", "aria-labelledby": "m-recent-title" });
  mount(view, h("div", { class: "page-head" }, h("div", null, h("h1", null, "模拟考试"),
    h("p", null, "非正式成绩，交卷后服务端判分；简答题由本人对照参考答案自评。"))), mBanner, quick, custom, mRecent);
  getOverview(data.bank_id).then((overview) => {
    showExamBanner(mBanner, navigate, overview.ongoing_exams);
    const exams = overview.recent_exams.filter((e) => e.score != null);
    mount(mRecent,
      h("div", { class: "row-between" }, h("h2", { class: "card-title", id: "m-recent-title" }, "最近模拟考试"),
        h("span", { class: "tag" }, "及格线 60")),
      exams.length ? examChart(exams) : h("p", { class: "hint" }, "还没有完成过模拟考试。按考试范围开考一次，看看自己的水平。"),
      h("a", { class: "m-row", href: "#/history" },
        h("span", { class: "m-row-ic", "aria-hidden": "true" }, h("span", { class: "icon", "data-icon": "history" })),
        h("span", { class: "m-row-t" }, "全部考试记录"), h("span", { class: "icon chev", "data-icon": "chevron", "aria-hidden": "true" })));
  }).catch(() => { /* 辅助信息，失败不影响开考 */ });

  if (!scope) {
    mount(quick, h("h2", { class: "card-title", id: "mock-title" }, "按考试范围模拟考试"),
      h("p", { class: "hint" }, "先设置你的考试范围，系统才能按范围组卷。"),
      h("div", { class: "actions" }, h("button", { type: "button", class: "btn btn-primary", onclick: () => navigate("/?setup=1") }, "设置考试范围")));
    return;
  }

  mount(quick, loading("正在统计题量…"));
  let inventory;
  try { inventory = (await post("/api/self-tests/inventory", scopeParams(scope))).counts; }
  catch (err) { mount(quick, errorBox(err)); return; }
  const counts = Object.fromEntries(TYPES.map((t) => [t, Math.min(PLAN[t], inventory[t] || 0)]));
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  const planned = Object.values(PLAN).reduce((a, b) => a + b, 0);
  const label = subjectIds.length ? `所选 ${subjectIds.length} 个题库文件` : profileLabel(data);
  const start = h("button", { type: "button", class: "btn btn-primary btn-lg", disabled: total === 0, onclick: begin },
    `开始考试 · ${total} 题 / ${DURATION} 分钟`);

  mount(quick,
    h("h2", { class: "card-title", id: "mock-title" }, subjectIds.length ? "按所选文件模拟考试" : "按考试范围模拟考试"),
    h("p", { class: "plan-lead" }, "范围：", h("b", null, label), "。范围内的标黄必答题每次都会抽到，其余随机抽题；总分 100 分，60 分及格。",
      lifesaver && h("b", null, warning)),
    h("div", { class: "kpis mock-kpis" },
      TYPES.filter((t) => PLAN[t]).map((t) => h("div", { class: "kpi" }, h("span", { class: "k" }, t),
        h("span", { class: "v" }, counts[t], h("small", null, "题")),
        h("span", { class: "d" }, `范围内共 ${inventory[t] || 0}\u00a0题`)))),
    total < planned && total > 0
      ? h("p", { class: "alert alert-warning", style: "margin-top:1rem" }, `范围内题量不足 ${planned} 题，将按现有 ${total} 题组卷。`) : null,
    total === 0 ? h("p", { class: "alert alert-warning", style: "margin-top:1rem" }, "范围内没有可自动判分的题，请换个范围或用自定义组卷。") : null,
    h("div", { class: "actions" }, start,
      subjectIds.length ? h("a", { class: "btn btn-ghost", href: "#/mock" }, "改为按考试范围") : null));

  async function begin() {
    const message = `开始模拟考试？共 ${total} 题，限时 ${DURATION} 分钟。`;
    if (!(await confirmDialog({ title: "开始模拟考试", confirmText: "开始考试",
      message: lifesaver ? message + "\n" + warning : message }))) return;
    start.disabled = true;
    try {
      const { data: res } = await requestWithMeta("POST", "/api/self-tests/start",
        { body: { ...scopeParams(scope), counts, duration_min: DURATION, lifesaver_rule: lifesaver } });
      invalidateCache("overview:");
      navigate(`/exam/${res.attempt_id}`);
    } catch (err) { toastError(err); start.disabled = false; }
  }

  let customLoaded = false;
  async function openCustom() {
    if (!custom.open || customLoaded) return;
    customLoaded = true;
    const box = h("div");
    custom.append(box);
    mount(box, loading());
    try { renderSelfTestPicker(box, { bankId: String(data.bank_id), dim: await getDimension(data.bank_id), navigate }); }
    catch (err) { mount(box, errorBox(err)); customLoaded = false; }
  }
}
