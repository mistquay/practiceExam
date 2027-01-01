// 电脑和平板的顶栏（≥769px；手机不显示，入口在底部导航和「我的」，见 app.js renderMobileChrome）。
// 顶部模式：常用项直接显示，练习记录和考试记录并进「记录」，右侧是搜题、AI 答疑、头像菜单；放不下时靠后的项收进「更多」。
// 左侧模式（≥1024px）：同一份节点由样式摊开成竖排，所有项直接列出，头像菜单的内容固定显示在底部。
import { h, mount, nw } from "./dom.js";
import { dropdown } from "./dropdown.js";
import { aiTopButton } from "./ai-panel.js";
import { onProfileChange, profileLabel } from "../state/profile.js";

const NAV_KEY = "practice-exam:nav-position"; // 只影响宽屏，记在本机；index.html 在首帧前已恢复
const sideMode = () => document.documentElement.dataset.nav === "side" && innerWidth >= 1024;
const icon = (name) => h("span", { class: "icon", "data-icon": name, "aria-hidden": "true" });
const link = ([href, text, glyph], cls) => h("a", { href: `#${href}`, "data-icon": glyph, class: cls }, text);

const navEl = document.getElementById("main-nav");
const userEl = document.getElementById("user-info");
let bar = null; // { items, more, drops }

/** 当前考试范围：范围加载或变化时更新（头像菜单和左侧导航底部是同一个节点） */
const scopeText = h("b");
const scopeBtn = h("button", { type: "button", class: "acct-scope-btn" }, "修改考试范围");
onProfileChange((data) => {
  const label = profileLabel(data);
  mount(scopeText, label ? nw(label, / ([·+]) /g) : data ? "还没有设置" : "");
  scopeBtn.textContent = label ? "修改考试范围" : "设置考试范围";
});

export const topbarReady = () => !!bar;

/** 退出、换账号、登录注册页：清空导航和用户区 */
export function clearTopbar() {
  observer.disconnect();
  bar = null;
  mount(navEl);
  mount(userEl);
}

export function renderTopbar({ user, navigate, logout, openPassword }) {
  const records = dropdown({ label: "记录", cls: "nav-records" },
    [link(["/records", "练习记录", "records"]), link(["/history", "考试记录", "history"])]);
  const more = dropdown({ label: "更多", cls: "nav-more" });
  const items = [
    link(["/", "学习台", "home"]),
    link(["/bank", "题库", "bank"]),
    link(["/search", "搜题", "search"], "side-only"),
    link(["/mock", "模拟考试", "exam"]),
    link(["/wrong", "错题本", "wrong"]),
    link(["/favorites", "收藏", "star"]),
    link(["/notes", "笔记", "note"]),
    records.el,
    user.role === "admin" ? link(["/admin", "管理", "admin"]) : null,
  ].filter(Boolean);
  mount(navEl, items, more.el);

  const name = user.name || user.employee_no || "";
  const row = (glyph, text, onclick, cls = "") => h("button", { type: "button", class: `acct-row ${cls}`.trim(), "aria-label": text, onclick },
    icon(glyph), h("span", null, text));
  scopeBtn.onclick = () => navigate("/?setup=1");
  const avatar = () => h("span", { class: "avatar", "aria-hidden": "true" }, name.slice(0, 1));
  const account = dropdown({ label: avatar(), cls: "acct", btnCls: "acct-btn", btnTitle: `账号菜单：${name}` }, [
    h("div", { class: "acct-who" }, avatar(), h("div", null, h("b", null, name), h("span", null, user.employee_no || ""))),
    h("div", { class: "acct-scope" }, h("span", null, "当前考试范围"), scopeText, scopeBtn),
    navToggle(() => account.btn.focus()),
    row("key", "修改密码", openPassword),
    row("logout", "退出登录", logout),
  ]);
  mount(userEl,
    h("a", { href: "#/search", class: "top-search", title: "搜题", "aria-label": "搜题" }, icon("search"), h("span", null, "搜题")),
    aiTopButton(),
    account.el);

  bar = { items, more, drops: [records, more, account] };
  observer.disconnect();
  observer.observe(navEl.parentElement);
  observer.observe(userEl); // AI 入口拿到状态后才出现，右侧变宽要重新排
  fit();
}

/** 切页：更新高亮（「记录」「更多」里有当前页时，按钮也高亮），收起打开的菜单 */
export function syncTopbar(path) {
  if (!bar) return;
  bar.drops.forEach((d) => d.close());
  for (const a of [...navEl.querySelectorAll("a[href]"), ...userEl.querySelectorAll("a[href]")]) {
    const href = a.getAttribute("href").slice(1);
    const active = href === "/" ? path === "/" : path.startsWith(href);
    a.classList.toggle("active", active);
    if (active) a.setAttribute("aria-current", "page");
    else a.removeAttribute("aria-current");
  }
  markDrops();
}

function markDrops() {
  bar.drops.forEach((d) => d.btn.classList.toggle("active", !!d.panel.querySelector("a.active")));
}

/* 按实际宽度排：先收起「搜题」两个字，再收起站名，还放不下就从末尾把导航项收进「更多」。
   窗口、浏览器缩放、AI 面板让位、左侧 / 顶部切换都会触发。 */
const observer = new ResizeObserver(() => fit());

function fit() {
  const { items, more } = bar;
  const box = navEl.parentElement;
  if (!box.clientWidth) return; // 手机上顶栏不显示
  box.removeAttribute("data-tight");
  items.forEach((el) => navEl.insertBefore(el, more.el));
  more.el.hidden = true;
  if (!sideMode()) {
    const limit = box.getBoundingClientRect().right - parseFloat(getComputedStyle(box).paddingRight) + 0.5;
    const over = () => userEl.getBoundingClientRect().right > limit;
    if (over()) box.dataset.tight = "1";
    if (over()) box.dataset.tight = "2";
    for (let i = items.length - 1; i > 0 && over(); i--) {
      more.el.hidden = false;
      more.panel.prepend(items[i]);
    }
  }
  markDrops();
}

/** 导航放到左侧 / 顶部（宽屏才有，窄屏由样式隐藏） */
function navToggle(afterTop) {
  const side = () => document.documentElement.dataset.nav === "side";
  const glyph = icon("");
  const text = h("span");
  const btn = h("button", { type: "button", class: "acct-row nav-toggle", onclick: toggle }, glyph, text);
  function sync() {
    glyph.dataset.icon = side() ? "layout-top" : "layout-side";
    text.textContent = side() ? "导航放到顶部" : "导航放到左侧";
  }
  function toggle() {
    const next = side() ? "top" : "side";
    try { localStorage.setItem(NAV_KEY, next); } catch { /* 无存储时仅本次生效 */ }
    const apply = () => {
      if (next === "side") document.documentElement.dataset.nav = "side";
      else delete document.documentElement.dataset.nav;
      sync();
      fit();
      if (next === "top") afterTop(); // 按钮收回头像菜单里，焦点交给头像
    };
    const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (document.startViewTransition && !reduce) document.startViewTransition(apply);
    else apply();
  }
  sync();
  return btn;
}
