// 我的（只在手机上有这一页，入口是底部导航「我的」）：头像、当前范围，错题本 / 收藏 / 笔记 / 练习记录 / 考试记录 / AI 设置，
// 修改考试范围、修改密码、管理（仅管理员）、退出登录。都是原来顶栏和导航里的入口，换个位置放。
import { getOverview } from "../api/catalog.js";
import { loadProfile, profileLabel } from "../state/profile.js";
import { getUser } from "../state/session.js";
import { openPasswordModal } from "../components/password-modal.js";
import { aiOwnAllowed, openAiSource, whenAi } from "../components/ai-panel.js";
import { h, mount, loading, errorBox } from "../components/dom.js";

export async function render(view, { navigate, logout, syncPasswordBanner }) {
  // 电脑和平板没有「我的」：原入口都在顶栏和导航里
  if (matchMedia("(min-width: 769px)").matches) { navigate("/"); return; }
  mount(view, loading());
  let data, overview = null;
  try {
    data = await loadProfile();
    await whenAi();
    overview = await getOverview(data.bank_id).catch(() => null);
  } catch (err) { mount(view, errorBox(err)); return; }

  const user = getUser();
  const name = user.name || user.employee_no || "";
  const label = profileLabel(data);
  const tile = (icon, text, extra, onclick, cls = "") => h("button", { type: "button", class: `me-tile ${cls}`, onclick },
    h("span", { class: "me-ic", "aria-hidden": "true" }, h("span", { class: "icon", "data-icon": icon })), text,
    extra != null ? h("small", null, extra) : null);
  const row = (icon, text, sub, onclick) => h("button", { type: "button", class: "me-row", onclick },
    h("span", { class: "me-ic", "aria-hidden": "true" }, h("span", { class: "icon", "data-icon": icon })),
    h("span", { class: "me-row-t" }, text, sub ? h("small", null, sub) : null),
    h("span", { class: "icon chev", "data-icon": "chevron", "aria-hidden": "true" }));

  mount(view,
    h("section", { class: "card me-card" },
      h("div", { class: "me-who" },
        h("span", { class: "me-avatar", "aria-hidden": "true" }, name.slice(0, 1)),
        h("div", null, h("b", null, name), h("span", null, [user.employee_no, user.role === "admin" ? "管理员" : null].filter(Boolean).join(" · ")))),
      h("div", { class: "me-scope" },
        h("div", null, h("small", null, "当前考试范围"), h("b", null, label
          ? label.split(" · ").flatMap((part, i, all) => [h("span", { class: "nw" }, i < all.length - 1 ? `${part} ·` : part), " "]) : "还没有设置考试范围")),
        h("button", { type: "button", class: "btn btn-ghost btn-sm", onclick: () => navigate("/?setup=1") }, label ? "修改" : "去设置"))),
    h("section", { class: "card me-grid", "aria-label": "常用入口" },
      tile("wrong", "错题本", overview ? `${overview.wrong_book} 题` : null, () => navigate("/wrong"), "warn"),
      tile("star-fill", "收藏", null, () => navigate("/favorites")),
      tile("note", "笔记", null, () => navigate("/notes")),
      tile("records", "练习记录", null, () => navigate("/records")),
      tile("history", "考试记录", null, () => navigate("/history")),
      aiOwnAllowed() ? tile("ai", "AI 设置", null, (e) => openAiSource(e.currentTarget), "ai") : null),
    h("section", { class: "card me-list" },
      row("star", "修改考试范围", null, () => navigate("/?setup=1")),
      row("key", "修改密码", null, () => openPasswordModal({ forced: !!getUser()?.must_change_password, onChanged: syncPasswordBanner })),
      user.role === "admin" ? row("admin", "管理", "仅管理员可见", () => navigate("/admin")) : null,
      h("button", { type: "button", class: "me-row", onclick: logout },
        h("span", { class: "me-ic", "aria-hidden": "true" }, h("span", { class: "icon", "data-icon": "logout" })),
        h("span", { class: "me-row-t" }, "退出登录"))));
}
