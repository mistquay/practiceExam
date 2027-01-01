// 错题本（服务端 /api/records/wrong，仅本人）
import { listWrong, removeWrong, clearWrong } from "../api/records.js";
import { listBanks } from "../api/banks.js";
import { listOf } from "../api/http.js";
import { getSelection } from "../state/selection.js";
import { h, mount, loading, errorBox, fmtDateTime } from "../components/dom.js";
import { dataTable } from "../components/table.js";
import { toast, toastError } from "../components/toast.js";
import { confirmDialog } from "../components/dialog.js";
import { askAiButton } from "../components/ai-panel.js";
import { favoriteButton, reloadFavorites } from "../components/favorite.js";

/** 练习错题本的路由（错题本页、练习完成页共用） */
export function wrongPracticePath(bank) {
  const q = new URLSearchParams({ bank, person: "", order: "random", source: "wrong", count: "50" });
  const { specialtyCode } = getSelection();
  if (specialtyCode) q.set("specialty", specialtyCode);
  return `/practice?${q.toString()}`;
}

export async function render(view, { navigate }) {
  const { bankId } = getSelection();
  const body = h("div");
  const countEl = h("span", { class: "card-count" });
  let rows = [];
  const practiceBtn = h("button", { class: "btn btn-primary btn-sm" }, "练习错题");
  const clearBtn = h("button", { class: "btn btn-danger btn-sm" }, "清空错题本");

  const practiceWrong = (bank) => navigate(wrongPracticePath(bank));

  // 练习已不要求专业；未在选题页选过题库时，默认用第一个已发布题库
  practiceBtn.addEventListener("click", async () => {
    if (bankId) {
      practiceWrong(bankId);
      return;
    }
    practiceBtn.disabled = true;
    try {
      const banks = (await listBanks()).filter((b) => !b.status || b.status === "active");
      if (banks.length) practiceWrong(String(banks[0].id));
      else toast("当前没有已发布的题库版本", "warning");
    } catch (err) {
      toastError(err);
    } finally {
      practiceBtn.disabled = false;
    }
  });

  clearBtn.addEventListener("click", async () => {
    if (!(await confirmDialog({ title: "清空错题本", confirmText: "清空", danger: true, message: "确定清空全部错题记录吗？此操作不可恢复。" }))) return;
    try {
      await clearWrong();
      toast("错题本已清空", "success");
      load();
    } catch (err) {
      toastError(err);
    }
  });

  mount(
    view,
    h(
      "section",
      { class: "card" },
      h("div", { class: "row-between" }, h("h1", { class: "card-title" }, "错题本", countEl), h("div", { class: "actions" }, practiceBtn, clearBtn)),
      body
    )
  );

  // 移除后只在本地删掉这一行，不重新拉整张表，滚动位置不变
  async function remove(row, btn) {
    if (!(await confirmDialog({ title: "移出错题本", confirmText: "移出", message: "确定把这道题移出错题本吗？答题记录、笔记不受影响，以后再答错会重新进入错题本。" }))) return;
    try {
      await removeWrong(row.stable_id);
      toast("已移出错题本", "success");
      rows = rows.filter((r) => r !== row);
      if (rows.length) btn.closest("tr").remove();
      draw();
    } catch (err) {
      toastError(err);
    }
  }

  function draw() {
    countEl.textContent = rows.length ? ` · ${rows.length} 题` : "";
    if (rows.length && body.querySelector("tbody")) return;
    const streak = (r) => `${r.correct_streak ?? 0}/${r.master_streak ?? 3}`;
    mount(
      body,
      rows.length ? h("p", { class: "hint" }, `答错或未作答进入错题本；连续答对 ${rows[0].master_streak} 次自动移出，中间答错一次重新计数；也可点「移除」手动移出。`) : null,
      h("div", { class: "wrong-list" }, dataTable(
        [
          // 窄屏只留题干和「移除」两列，题型、次数等收进题干下方一行
          { title: "题干", card: "main", render: (r) => [h("div", { class: "cell-stem" }, r.stem || r.stable_id),
            // 只在手机上显示的一行：今年的日期省掉年份；「最近答错 + 时间」不从中间断开
            h("div", { class: "wrong-meta" }, `${r.qtype || ""} · 错 ${r.wrong_count} 次 · 连对 ${streak(r)} · `,
              h("span", { class: "nw" }, `最近答错 ${shortDateTime(r.last_wrong_at)}`))] },
          { title: "题型", key: "qtype", card: "hide" },
          { title: "错误次数", key: "wrong_count", card: "hide" },
          { title: "最近答错", render: (r) => shortDateTime(r.last_wrong_at), card: "hide" },
          { title: "连续答对", render: streak, card: "hide" },
          { title: "操作", card: "act", render: (r) => h("div", { class: "actions-inline" },
            askAiButton(r.stable_id, () => ({ kind: "wrong", choice: r.last_answer || "" })),
            favoriteButton(r.stable_id),
            h("button", { class: "btn btn-ghost btn-sm", onclick: (e) => remove(r, e.currentTarget) }, "移除")) },
        ],
        rows,
        "错题本为空",
        { cards: true }
      ))
    );
  }

  async function load() {
    mount(body, loading());
    reloadFavorites();
    try {
      rows = listOf(await listWrong(bankId));
      draw();
    } catch (err) {
      mount(body, errorBox(err));
    }
  }
  load();
}

/** 今年的时间省掉年份（12-31 11:13），往年保留年份；省下的宽度给题干 */
function shortDateTime(value) {
  const full = fmtDateTime(value);
  return full.startsWith(`${new Date().getFullYear()}-`) ? full.slice(5) : full;
}
