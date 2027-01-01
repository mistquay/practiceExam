// 题目收藏（星形）：每个用户每题一条，按 stable_id 识别同一题，存服务端。
// 状态只取题目编号，不带答案，考试作答页也能用；和考试里的「标记」（旗子，只属于那场考试）是两件事。
import { get, put, del } from "../api/http.js";
import { h } from "./dom.js";
import { toastError } from "./toast.js";

let ids = null; // Promise<Set<stable_id>>

/** 每次进入有星标的页面时调用一次，重新拉取本人收藏（换账号登录后不会串号） */
export function reloadFavorites() {
  ids = get("/api/favorites/ids").then((d) => new Set(d.ids));
  ids.catch(() => {});
}

/** 当前收藏数（收藏 / 笔记页切换按钮上的数量） */
export const favoriteCount = () => ids.then((set) => set.size);

export const removeFavorite = (stableId) => del(`/api/favorites/${encodeURIComponent(stableId)}`);

function paint(btn, on) {
  btn.classList.toggle("on", on);
  btn.setAttribute("aria-pressed", String(on));
  btn.title = on ? "取消收藏" : "收藏这道题，以后在「收藏」里看";
  btn.lastChild.textContent = on ? "已收藏" : "收藏";
}

/** 收藏 / 取消收藏按钮：点一下立即变，保存失败再变回来；onChange 在状态变化后调用 */
export function favoriteButton(stableId, onChange) {
  const btn = h("button", { type: "button", class: "q-fav", dataset: { sid: stableId }, onclick: toggle },
    h("span", { class: "icon", "aria-hidden": "true" }), h("span"));
  paint(btn, false);
  ids.then((set) => paint(btn, set.has(stableId)), () => {});

  async function toggle() {
    btn.disabled = true;
    try {
      const set = await ids;
      const apply = (on) => {
        if (on) set.add(stableId);
        else set.delete(stableId);
        document.querySelectorAll(`.q-fav[data-sid="${stableId}"]`).forEach((el) => paint(el, on));
        onChange?.();
      };
      const on = !set.has(stableId);
      apply(on);
      try {
        await (on ? put(`/api/favorites/${encodeURIComponent(stableId)}`) : removeFavorite(stableId));
      } catch (err) { apply(!on); throw err; }
    } catch (err) {
      toastError(err);
    } finally {
      btn.disabled = false;
    }
  }
  return btn;
}
