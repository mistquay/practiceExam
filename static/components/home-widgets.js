// 学习台和其他页共用的小部件：最近模拟考试柱状图、未交卷横幅、手机大圆环。
import { listMyExams } from "../api/exam.js";
import { h, mount, fmtDateTime } from "./dom.js";

const SVG_NS = "http://www.w3.org/2000/svg";
export function svg(tag, attrs, ...children) {
  const el = document.createElementNS(SVG_NS, tag);
  Object.entries(attrs || {}).forEach(([k, v]) => { if (v != null) el.setAttribute(k, String(v)); });
  children.flat(Infinity).forEach((c) => { if (c != null) el.append(c instanceof Node ? c : String(c)); });
  return el;
}

/** 最近模拟考试成绩柱状图（60 分及格线虚线，最近一次主色） */
export function examChart(exams) {
  const top = 18, bot = 126, left = 30, w = 270 / Math.max(exams.length, 4);
  const y = (v) => bot - v / 100 * (bot - top);
  const label = exams.map((e) => `${fmtDateTime(e.submitted_at).slice(5, 10)} ${Math.round(e.score)} 分`).join("，");
  return svg("svg", { class: "chart", viewBox: "0 0 300 150", width: "100%", role: "img", "aria-label": `最近模拟考试成绩：${label}` },
    [0, 60, 100].flatMap((t) => [
      svg("text", { x: 22, y: y(t) + 4, "text-anchor": "end" }, String(t)),
      svg("line", { x1: left, x2: 300, y1: y(t), y2: y(t), stroke: t === 60 ? "var(--warn)" : "var(--border-soft)",
        "stroke-dasharray": t === 60 ? "4 4" : null }),
    ]),
    exams.flatMap((e, i) => {
      const cx = left + w * i + w / 2, v = Math.max(0, Math.min(100, Number(e.score)));
      const last = i === exams.length - 1;
      return [
        svg("rect", { x: cx - 13, y: y(v), width: 26, height: Math.max(1, bot - y(v)), rx: 6,
          fill: last ? "var(--primary)" : "var(--todo)" }),
        svg("text", { class: "val", x: cx, y: y(v) - 6, "text-anchor": "middle" }, String(Math.round(v))),
        svg("text", { x: cx, y: 144, "text-anchor": "middle" }, fmtDateTime(e.submitted_at).slice(5, 10)),
      ];
    }));
}

/** 未交卷考试横幅「继续作答」；preloaded 为学习概况里已带回的进行中考试 */
export async function showExamBanner(box, navigate, preloaded) {
  try {
    const ongoing = Array.isArray(preloaded)
      ? preloaded
      : (await listMyExams()).filter((e) => e.status === "in_progress");
    mount(box, ongoing.map((e) => h("div", { class: "alert alert-warning row-between" },
      h("span", null, `你有未交卷的考试「${e.name || e.template_name || e.id}」，截止 ${fmtDateTime(e.deadline_at)}`),
      h("button", { class: "btn btn-primary btn-sm", onclick: () => navigate(`/exam/${e.id}`) }, "继续作答"))));
  } catch {
    // 横幅是辅助信息，失败不打扰主流程
  }
}

/** 手机大圆环：外圈刻度；pct 为填充比例（0–100），segs = [[颜色, 权重]] 按权重分段填满 pct；center 放在环中间 */
export function mRing(pct, segs, center) {
  const size = 132, sw = 12, c = size / 2, r = c - sw / 2 - 9, C = 2 * Math.PI * r;
  const total = segs.reduce((a, [, v]) => a + v, 0);
  let off = 0;
  const arcs = segs.map(([color, v]) => {
    const len = total ? C * (Math.max(0, Math.min(100, pct)) / 100) * (v / total) : 0;
    const el = svg("circle", { cx: c, cy: c, r, fill: "none", stroke: color, "stroke-width": sw,
      "stroke-dasharray": `${len.toFixed(2)} ${(C - len).toFixed(2)}`, "stroke-dashoffset": (-off).toFixed(2) });
    off += len;
    return el;
  });
  const ticks = Array.from({ length: 60 }, (_, i) => {
    const a = i / 60 * Math.PI * 2, r1 = r + sw / 2 + 3, r2 = r1 + (i % 5 ? 3 : 5.5);
    return svg("line", { x1: (c + r1 * Math.cos(a)).toFixed(1), y1: (c + r1 * Math.sin(a)).toFixed(1),
      x2: (c + r2 * Math.cos(a)).toFixed(1), y2: (c + r2 * Math.sin(a)).toFixed(1), class: "tick" });
  });
  return h("div", { class: "m-ring" },
    svg("svg", { viewBox: `0 0 ${size} ${size}`, "aria-hidden": "true" }, ticks,
      svg("circle", { cx: c, cy: c, r, fill: "none", class: "track", "stroke-width": sw }), arcs),
    h("div", { class: "m-ring-c" }, center));
}
