// 入口：hash 路由 + 会话守卫。视图按需动态加载（原生 ESM，无构建链）。
import { onUnauthorized } from "./api/http.js";
import * as authApi from "./api/auth.js";
import { loadSession, revalidateSession, clearSession, getUser, sessionAgeMs } from "./state/session.js";
import { canAccess } from "./route-access.js";
import { resetSelection } from "./state/selection.js";
import { clearAllDrafts, claimDrafts } from "./state/exam-draft.js";
import { loadProfile, clearProfile, onProfileChange, cachedProfile } from "./state/profile.js";
import { loadPracticeDraft } from "./state/practice-draft.js";
import { loadPrefs } from "./state/home-prefs.js";
import { myScope, practicePath } from "./components/scope.js";
import { clearCache } from "./state/cache.js";
import { h, mount, errorBox, loading } from "./components/dom.js";
import { openPasswordModal, closePasswordModal } from "./components/password-modal.js";
import { toastError } from "./components/toast.js";
import { aiMobileButton, refreshAi, resetAi } from "./components/ai-panel.js";
import { renderTopbar, syncTopbar, clearTopbar, topbarReady } from "./components/topbar.js";

const routes = [
  { pattern: "/login", load: () => import("./views/login.js"), public: true },
  { pattern: "/register", load: () => import("./views/register.js"), public: true },
  { pattern: "/", load: () => import("./views/home.js") },
  { pattern: "/bank", load: () => import("./views/bank.js") },
  { pattern: "/search", load: () => import("./views/search.js") },
  { pattern: "/mock", load: () => import("./views/mock.js") },
  { pattern: "/practice", load: () => import("./views/practice.js") },
  { pattern: "/study", load: () => import("./views/study.js") },
  { pattern: "/exam/:id", load: () => import("./views/exam.js") },
  { pattern: "/wrong", load: () => import("./views/wrong-book.js") },
  { pattern: "/favorites", load: () => import("./views/saved.js") },
  { pattern: "/notes", load: () => import("./views/saved.js") },
  { pattern: "/records", load: () => import("./views/practice-records.js") },
  { pattern: "/history", load: () => import("./views/exam-history.js") },
  { pattern: "/me", load: () => import("./views/me.js") },
  { pattern: "/admin", load: () => import("./views/admin/index.js"), admin: true },
  { pattern: "/admin/:tab", load: () => import("./views/admin/index.js"), admin: true },
];

const root = document.getElementById("app");
const pwdBanner = h("div", { class: "pwd-banner", hidden: true });
root.parentNode.insertBefore(pwdBanner, root);

/* ---------- 手机外壳（≤768px；电脑和平板上 .m-only 不显示，见 style.css、mobile.css） ----------
   页签页（学习台 / 题库 / 考试 / 我的）：页头 + 底部悬浮导航和「继续 / 开始」主按钮；
   二级页（搜题、错题本、收藏、笔记、记录、改范围、管理）：页头只有返回；答题、看题、考试作答：都不显示。 */
const M_TABS = [["/", "学习台", "home"], ["/bank", "题库", "bank"], ["/mock", "考试", "exam"], ["/me", "我的", "user"]];
const mHead = h("header", { class: "m-head m-only" });
const mTabs = h("nav", { class: "m-tabbar m-only", "aria-label": "主导航" });
root.parentNode.insertBefore(mHead, pwdBanner);
document.body.append(mTabs);
let lastTab = "/";

function mobileKind(path, query) {
  if (path === "/practice" || path === "/study" || path.startsWith("/exam/")) return "full";
  if (path === "/" && query.get("setup") === "1") return "sub";
  return M_TABS.some(([href]) => href === path) ? "tab" : "sub";
}

/** 底部主按钮：有本范围的练习草稿就继续，否则按学习台的练习设置开始 */
function fabResume() {
  const draft = loadPracticeDraft();
  const prof = cachedProfile();
  return !!(draft && prof && String(draft.bankId) === String(prof.bank_id));
}
function fabGo() {
  if (fabResume()) return navigate("/practice?resume=1");
  const scope = myScope(cachedProfile());
  if (!scope) return navigate("/?setup=1");
  const p = loadPrefs();
  navigate(practicePath(scope, { source: p.source, order: p.order, count: p.count, qtypes: p.qtypes }));
}

function renderMobileChrome(user) {
  const { path, query } = parseHash();
  const kind = user ? mobileKind(path, query) : "";
  if (kind) document.documentElement.dataset.m = kind;
  else delete document.documentElement.dataset.m;
  if (!kind || kind === "full") { mount(mHead); mount(mTabs); return; }
  if (kind === "sub") {
    mount(mHead, h("button", { type: "button", class: "m-back", onclick: () => navigate(lastTab) },
      h("span", { class: "icon", "data-icon": "back", "aria-hidden": "true" }), "返回"));
    mount(mTabs);
    return;
  }
  lastTab = path;
  const [, title] = M_TABS.find(([href]) => href === path);
  mount(mHead,
    h("h1", { class: "m-title" }, title),
    path === "/" || path === "/bank"
      ? h("a", { class: "m-icon-btn", href: "#/search", "aria-label": "搜题", title: "搜题" },
        h("span", { class: "icon", "data-icon": "search", "aria-hidden": "true" }))
      : null,
    aiMobileButton());
  const resume = fabResume();
  mount(mTabs,
    h("div", { class: "m-tabs" }, M_TABS.filter(([href]) => canAccess(match(href)?.route, user)).map(([href, text, icon]) =>
      h("a", { href: `#${href}`, class: href === path ? "on" : null, "aria-current": href === path ? "page" : null },
        h("span", { class: "icon", "data-icon": icon, "aria-hidden": "true" }), h("span", null, text)))),
    h("button", { type: "button", class: "m-fab", onclick: fabGo, "aria-label": resume ? "继续上次练习" : "开始练习" },
      h("span", { class: "icon", "data-icon": "play", "aria-hidden": "true" }), h("span", null, resume ? "继续" : "开始")));
}

function syncPasswordBanner() {
  const user = getUser();
  if (!user || !user.must_change_password) {
    pwdBanner.hidden = true;
    mount(pwdBanner);
    return;
  }
  pwdBanner.hidden = false;
  mount(
    pwdBanner,
    h(
      "div",
      { class: "alert alert-warning row-between", role: "status" },
      h("span", null, "你当前使用的是初始或临时密码，为保障账号安全请尽快修改密码。"),
      h("button", {
        type: "button",
        class: "btn btn-primary btn-sm",
        onclick: () => openPasswordModal({ forced: true, onChanged: syncPasswordBanner }),
      }, "立即修改密码")
    )
  );
}

let cleanup = null;
let sessionReady = false;
let renderRevision = 0;
let chromeUserKey = "";
let prefetched = false;
const SESSION_REVALIDATE_MS = 30000;

const LEARNER_PREFETCH = [
  () => import("./views/home.js"),
  () => import("./views/bank.js"),
  () => import("./views/mock.js"),
  () => import("./views/practice.js"),
  () => import("./views/wrong-book.js"),
];

function schedulePrefetch() {
  if (prefetched) return;
  prefetched = true;
  const run = () => {
    LEARNER_PREFETCH.forEach((fn) => fn().catch(() => {}));
  };
  if (typeof requestIdleCallback === "function") requestIdleCallback(run, { timeout: 1500 });
  else setTimeout(run, 400);
}

export function navigate(path) {
  if (location.hash === `#${path}`) render();
  else location.hash = path;
}

function parseHash() {
  const raw = location.hash.replace(/^#/, "") || "/";
  const [path, qs] = raw.split("?");
  return { path: path || "/", query: new URLSearchParams(qs || "") };
}

function match(path) {
  const parts = path.split("/").filter(Boolean);
  for (const route of routes) {
    const segs = route.pattern.split("/").filter(Boolean);
    if (segs.length !== parts.length) continue;
    const params = {};
    const ok = segs.every((seg, i) => {
      if (seg.startsWith(":")) {
        params[seg.slice(1)] = decodeURIComponent(parts[i]);
        return true;
      }
      return seg === parts[i];
    });
    if (ok) return { route, params };
  }
  return null;
}

async function ensureSession() {
  const previousUser = getUser();
  sessionReady = false;
  try {
    const user = await loadSession();
    if (!user) return false;
    claimDrafts(user.id);
    if (previousUser && (previousUser.id !== user.id || previousUser.role !== user.role)) {
      resetSelection();
      clearProfile();
      clearCache();
    }
    sessionReady = true;
  } catch (err) {
    if (err.status !== 401) toastError(err);
    return false;
  }
  return true;
}

// 首帧的 data-boot 让顶栏先隐身（见 index.html），会话有了结论再显示
const booted = () => document.documentElement.removeAttribute("data-boot");

function renderChrome() {
  booted();
  const user = getUser();
  renderMobileChrome(user);
  if (!user) {
    chromeUserKey = "";
    clearTopbar();
    syncPasswordBanner();
    return;
  }
  const { path } = parseHash();
  const key = `${user.id}:${user.role}:${user.name || ""}:${user.employee_no || ""}`;
  syncPasswordBanner();
  // 同一账号切页只更新高亮，不重建顶栏 DOM（零闪烁）
  if (chromeUserKey !== key || !topbarReady()) {
    chromeUserKey = key;
    renderTopbar({ user, navigate, logout,
      openPassword: () => openPasswordModal({ forced: !!getUser()?.must_change_password, onChanged: syncPasswordBanner }) });
  }
  syncTopbar(path);
}

// 外包练习草稿的键跟着范围走：范围拿到后再刷新一次手机主按钮「继续 / 开始」
onProfileChange(() => { if (getUser()) renderMobileChrome(getUser()); });

async function logout() {
  clearAllDrafts();
  resetLocalState();
  try {
    await authApi.logout();
  } catch (err) {
    if (err.status !== 401) toastError(err);
  }
  resetLocalState();
  navigate("/login");
}

function resetLocalState() {
  renderRevision++;
  chromeUserKey = "";
  closePasswordModal();
  clearSession();
  mount(root);
  clearTopbar();
  renderMobileChrome(null);
  syncPasswordBanner();
  resetSelection();
  clearProfile();
  clearCache();
  resetAi();
  sessionReady = false;
}

async function render() {
  const revision = ++renderRevision;
  if (typeof cleanup === "function") cleanup();
  cleanup = null;

  const { path, query } = parseHash();
  const found = match(path);
  if (!found) {
    document.documentElement.toggleAttribute("data-auth", !getUser());
    booted();
    mount(root, errorBox(`页面不存在：${path}`));
    return;
  }
  const { route, params } = found;
  // 登录、注册页不显示导航，内容居中（样式见 style.css「登录、注册页」）
  document.documentElement.toggleAttribute("data-auth", !!route.public);

  // 管理路由与首次加载严格阻塞验证会话并先行清空旧管理 UI；
  // 普通页面在已有有效会话时零闪烁直接复用顶栏与内存会话，后台静默复验（401 统一兜底）。
  const canFastPass = !route.public && !route.admin && sessionReady && !!getUser();

  if (route.public) {
    booted();
    chromeUserKey = "";
    clearSession();
    clearTopbar();
    resetSelection();
    clearProfile();
    clearCache();
    sessionReady = false;
  } else if (!canFastPass) {
    chromeUserKey = "";
    mount(root, loading());
    clearTopbar();
    const ready = await ensureSession();
    if (revision !== renderRevision) return;
    if (!ready) {
      resetLocalState();
      const redirect = encodeURIComponent(location.hash.replace(/^#/, ""));
      location.hash = `/login?redirect=${redirect}`;
      return;
    }
  } else if (sessionAgeMs() > SESSION_REVALIDATE_MS) {
    const prev = getUser();
    revalidateSession()
      .then((user) => {
        if (!user || !prev) return;
        if (user.id !== prev.id || user.role !== prev.role) {
          claimDrafts(user.id);
          resetSelection();
          clearProfile();
          clearCache();
          chromeUserKey = "";
          renderChrome();
        }
      })
      .catch(() => { /* 401 已由 http.js 统一回调处理 */ });
  }
  renderChrome();
  if (!route.public) {
    loadProfile().catch(() => { /* 方向是辅助信息，失败不影响页面 */ });
    refreshAi(); // AI 入口跟随状态（考试未交卷时全部隐藏）
    schedulePrefetch();
  }

  if (!canAccess(route, getUser())) {
    mount(root, errorBox("无权限：仅管理员可访问"), h("a", { href: "#/", class: "btn btn-primary" }, "返回首页"));
    return;
  }

  // 每次渲染用新容器：上一个视图未完成的异步回调写入的是已脱离文档的旧容器，互不干扰
  const view = h("div", { class: "view" });
  try {
    const mod = await route.load();
    if (revision !== renderRevision) return;
    mount(root, view);
    const dispose = await mod.render(view, { params, query, navigate, onLogin: handleLogin, logout, syncPasswordBanner });
    if (revision === renderRevision) {
      cleanup = dispose;
      announceView(view);
    } else if (typeof dispose === "function") dispose();
  } catch (err) {
    if (revision !== renderRevision) return;
    // 后端发版后旧页面懒加载模块会 410 或出现导出错配：自动穿透 CDN 缓存刷新一次。
    const msg = String(err && err.message ? err.message : err);
    if (err instanceof TypeError || err instanceof SyntaxError || /imported module|export named|Loading module/i.test(msg)) {
      try {
        const mark = `${window.__APP_BUILD__ || "legacy"}:${path}`;
        if (sessionStorage.getItem("app-chunk-reloaded") !== mark) {
          sessionStorage.setItem("app-chunk-reloaded", mark);
          location.replace(`${location.pathname}?_v=${Date.now()}${location.hash}`);
          return;
        }
      } catch { /* 无法写存储时退回错误提示 */ }
    }
    mount(root, view);
    mount(view, errorBox(err));
  }
}

// 单页切换后同步标题；视图自身没有接管焦点时（焦点落在 body 或已被移除的旧节点上），
// 把焦点移到主区域，读屏软件从新页面开头朗读，键盘用户不必再从顶栏 Tab 过来。
const APP_TITLE = document.title;
let firstRender = true;
function announceView(view) {
  const heading = view.querySelector("h1, h2");
  document.title = heading ? `${heading.textContent} · ${APP_TITLE}` : APP_TITLE;
  const active = document.activeElement;
  if (!firstRender && (!active || active === document.body || !active.isConnected)) focusMain({ preventScroll: true });
  firstRender = false;
}

// main 只在被程序聚焦时临时可聚焦：常驻 tabindex 会让点击空白处把焦点吸到 main，
// 进而触发组件（如标签下拉）的 focusout 关闭逻辑。
function focusMain(options) {
  root.setAttribute("tabindex", "-1");
  root.addEventListener("blur", () => root.removeAttribute("tabindex"), { once: true });
  root.focus(options);
}

document.querySelector(".skip-link")?.addEventListener("click", (event) => {
  event.preventDefault(); // href="#app" 只为语义，不能改动 hash 路由
  focusMain();
});

async function handleLogin() {
  sessionReady = false;
  return ensureSession();
}

onUnauthorized(() => {
  if (!sessionReady && !getUser()) return;
  resetLocalState();
  renderChrome();
  if (!parseHash().path.startsWith("/login")) navigate("/login");
});

// 清理缓存穿透参数 ?_v=...，保持地址栏整洁
if (location.search) {
  const qs = new URLSearchParams(location.search);
  if (qs.has("_v")) {
    qs.delete("_v");
    const rest = qs.toString();
    history.replaceState(null, "", `${location.pathname}${rest ? `?${rest}` : ""}${location.hash}`);
  }
}

if (!window.__APP_BOOTED__) {
  window.__APP_BOOTED__ = true;
  window.addEventListener("hashchange", render);
  render();
}
