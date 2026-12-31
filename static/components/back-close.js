// 手机返回键先关浮层：抽屉、全屏层打开时压一条同地址的历史记录，按返回键只关它，不离开当前页（不改 hash，不触发路由）。
// 电脑和平板（≥769px）不压记录，行为不变。
const MOBILE = matchMedia("(max-width: 768px)");
const stack = [];
let skip = 0;

addEventListener("popstate", () => {
  if (skip) { skip--; return; }
  const entry = stack.pop();
  if (entry) entry.close();
});

/** 打开浮层时调用，传入关闭函数；返回 release，浮层自己关闭时调用（撤掉那条历史记录）。 */
export function onBack(close) {
  if (!MOBILE.matches) return () => {};
  const entry = { close };
  const hash = location.hash;
  stack.push(entry);
  history.pushState(history.state, "");
  return () => {
    const i = stack.indexOf(entry);
    if (i < 0) return;
    stack.splice(i, 1);
    // 关浮层的同时跳了页（如抽屉里点「开始练习」）就不回退，否则会把这次跳转撤掉
    setTimeout(() => {
      if (location.hash !== hash) return;
      skip++;
      history.back();
    });
  };
}


/** 折叠卡（<details>）在手机上展开成全屏抽屉时，返回键先把它收起 */
export function backCloseDetails(el) {
  let release = () => {};
  el.addEventListener("toggle", () => {
    if (el.open) release = onBack(() => { el.open = false; });
    else { release(); release = () => {}; }
  });
  return el;
}
