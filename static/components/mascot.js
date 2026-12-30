// 注册页角色「小插」：原创插头小家伙，SVG + CSS 动画。
// 状态由 data-state 切换显示哪些部件（hello / wait / busy / nap / tired / shy / oops），
// 点一下 poke() 跳一下并冒一句气泡；动画只动 transform / opacity。
import { h } from "./dom.js";

const SVG = `<svg viewBox="0 0 160 160" class="m-svg" aria-hidden="true" focusable="false">
  <ellipse class="m-shadow" cx="80" cy="148" rx="34" ry="5"/>
  <path class="m-cable" d="M80 126 C80 146 112 150 124 138 C132 130 142 132 146 142"/>
  <g class="m-spark"><path d="M34 34v14M27 41h14"/><path d="M132 22v10M127 27h10"/><path d="M140 66v12M134 72h12"/></g>
  <g class="m-body">
    <g class="m-prongs"><rect x="58" y="20" width="12" height="30" rx="4"/><rect x="90" y="20" width="12" height="30" rx="4"/></g>
    <rect class="m-shell" x="36" y="44" width="88" height="84" rx="28"/>
    <rect class="m-face" x="47" y="56" width="66" height="56" rx="20"/>
    <g class="eyes e-open"><circle cx="67" cy="80" r="6.5"/><circle cx="93" cy="80" r="6.5"/><circle class="hi" cx="69.5" cy="77.5" r="2.2"/><circle class="hi" cx="95.5" cy="77.5" r="2.2"/></g>
    <g class="eyes e-closed"><path d="M60 80q7 6 14 0M86 80q7 6 14 0"/></g>
    <g class="eyes e-happy"><path d="M60 83q7-8 14 0M86 83q7-8 14 0"/></g>
    <g class="eyes e-oops"><path d="M61 75l9 5-9 5M99 75l-9 5 9 5"/></g>
    <ellipse class="cheek" cx="57" cy="95" rx="6" ry="3.6"/><ellipse class="cheek" cx="103" cy="95" rx="6" ry="3.6"/>
    <path class="mouth mo-smile" d="M73 95q7 7 14 0"/>
    <ellipse class="mouth mo-o" cx="80" cy="98" rx="4" ry="4.5"/>
    <path class="mouth mo-flat" d="M75 98h10"/>
  </g>
  <path class="m-sweat" d="M122 54q7 10 0 15q-7-5 0-15z"/>
  <g class="m-zzz"><text x="112" y="44">z</text><text x="126" y="28">Z</text></g>
</svg>`;

export const MASCOT_NAME = "小插";

export function createMascot({ state = "hello", pokeLines = [] } = {}) {
  const bubble = h("div", { class: "m-bubble", role: "status", "aria-live": "polite" });
  const button = h("button", { type: "button", class: "mascot", "aria-label": `${MASCOT_NAME}，点一下试试` });
  button.innerHTML = SVG; // 固定的内置图形，不含任何外部数据
  button.dataset.state = state;
  const stage = h("div", { class: "m-stage" }, bubble, button,
    h("p", { class: "m-name" }, MASCOT_NAME, h("small", null, "值班插头")));
  let bubbleTimer = 0;
  let reactTimer = 0;

  function say(text, ms = 2600) {
    clearTimeout(bubbleTimer);
    bubble.textContent = text;
    bubble.classList.remove("show");
    void bubble.offsetWidth; // 重新触发出现动画
    bubble.classList.add("show");
    bubbleTimer = setTimeout(() => bubble.classList.remove("show"), ms);
  }

  function react(cls, ms = 700) {
    clearTimeout(reactTimer);
    button.classList.remove("poke", "no");
    void button.offsetWidth;
    button.classList.add(cls);
    reactTimer = setTimeout(() => button.classList.remove(cls), ms);
  }

  button.addEventListener("click", () => {
    react("poke");
    if (pokeLines.length) say(pokeLines[Math.floor(Math.random() * pokeLines.length)]);
  });

  return {
    el: stage,
    say,
    setState(next) { button.dataset.state = next; },
    shake() { react("no", 900); },
    dispose() { clearTimeout(bubbleTimer); clearTimeout(reactTimer); },
  };
}

/** 小尺寸静态头像（AI 答疑面板用）：idle 静止，wait 轻轻晃；不可点 */
export function mascotAvatar(state = "idle") {
  const el = h("span", { class: "mascot ai-avatar", "aria-hidden": "true" });
  el.innerHTML = SVG; // 固定的内置图形
  el.dataset.state = state;
  return el;
}
