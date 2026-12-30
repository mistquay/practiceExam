// 微动效：数字滚动与成绩圆环。只改文字和 SVG 描边，不阻塞操作；系统开启「减少动态效果」时直接显示结果。
const SVG_NS = "http://www.w3.org/2000/svg";
const reduced = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

// 把 root 内带 data-count 的元素第一个文字节点从 0 滚到目标值（约 0.7 秒，缓出）；
// 中间帧取整，最后一帧写回原文，小数分数（如 42.5）不会被四舍五入
export function countUp(root) {
  if (reduced()) return;
  root.querySelectorAll("[data-count]").forEach((el) => {
    const to = Number(el.dataset.count);
    const node = el.firstChild;
    if (!Number.isFinite(to) || to <= 0 || node?.nodeType !== Node.TEXT_NODE) return;
    const final = node.textContent;
    const start = performance.now();
    const step = (now) => {
      const k = Math.min(1, (now - start) / 700);
      node.textContent = k < 1 ? String(Math.floor(to * (1 - (1 - k) ** 3))) : final;
      if (k < 1) requestAnimationFrame(step);
    };
    node.textContent = "0";
    requestAnimationFrame(step);
  });
}

// 成绩圆环：描边画到得分比例，颜色随通过与否；纯装饰，分数文字仍在旁边
export function scoreRing(score, total, passed) {
  const ratio = total ? Math.max(0, Math.min(1, score / total)) : 0;
  const ring = document.createElementNS(SVG_NS, "svg");
  ring.setAttribute("class", `score-ring ${passed === true ? "pass" : passed === false ? "fail" : ""}`);
  ring.setAttribute("viewBox", "0 0 120 120");
  ring.setAttribute("aria-hidden", "true");
  ring.style.setProperty("--ratio", String(ratio));
  for (const cls of ["track", "fill"]) {
    const c = document.createElementNS(SVG_NS, "circle");
    c.setAttribute("class", cls);
    c.setAttribute("cx", "60");
    c.setAttribute("cy", "60");
    c.setAttribute("r", "52");
    c.setAttribute("pathLength", "100");
    ring.append(c);
  }
  return ring;
}
