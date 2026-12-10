// Node >=22，真实独立 Chrome CDP 浏览器验收；不得连接运行库或个人浏览器。
// 流程：设置考试范围（人员题库 + 子专业）→ 学习台 → 题库页按文件 → 按范围练习 →
// 高级筛选标签菜单的手机端交互 → 按考试范围模拟考试（含 19 道标黄必答题）→ 交卷与记录。
// 需 EXAM_BROWSER_CDP=ws://127.0.0.1:port/devtools/page/id、EXAM_BROWSER_URL、
// EXAM_BROWSER_USER、EXAM_BROWSER_PASSWORD；详见 docs/acceptance/PRACTICE_FILTERS.md。
import assert from 'node:assert/strict';
import { command, close } from './browser_cdp.mjs';

const origin = process.env.EXAM_BROWSER_URL;
const username = process.env.EXAM_BROWSER_USER;
const password = process.env.EXAM_BROWSER_PASSWORD;
assert(origin && username && password, '必须指定隔离服务 URL 和验收账号');
assert(['127.0.0.1', 'localhost'].includes(new URL(origin).hostname), '仅允许本地隔离服务');
const evaluate = async (js) => JSON.parse(await command('eval', `(async()=>JSON.stringify(await (${js})))()`));
async function pointerClick(expression) {
  const point = await evaluate(`(() => { const e=${expression};
    e.scrollIntoView({block:'center',behavior:'instant'});
    const r=e.getBoundingClientRect(); return {x:r.x+r.width/2,y:r.y+r.height/2}; })()`);
  await command('cua', 'click', String(point.x), String(point.y));
}
async function act(selector, method, ...args) {
  const tags = 'form:not(.self-test-form) exam-tag-picker:has(.tag-picker-trigger[aria-label="题目标签"])';
  if (selector.startsWith('.tag-picker ')) selector = tags + selector.slice('.tag-picker'.length);
  else if (selector.startsWith('.tag-picker-trigger')) selector = `${tags} ${selector}`;
  const element = `document.querySelector(${JSON.stringify(selector)})`;
  if (method === 'click') return pointerClick(element);
  if (method === 'check') {
    if (!await evaluate(`${element}.checked`)) await pointerClick(`${element}.closest('label')`);
    assert.equal(await evaluate(`${element}.checked`), true);
    return;
  }
  return command('locator', JSON.stringify({
    steps: [{ m: 'locator', args: [selector] }], action: { m: method, args },
  }));
}
const byText = (selector, text) => `[...document.querySelectorAll(${JSON.stringify(selector)})].find(e=>e.textContent.trim().startsWith(${JSON.stringify(text)}))`;
const button = (name) => pointerClick(`[...(document.querySelector('.tag-picker-panel:not([hidden])') || document).querySelectorAll('button')].find(e=>e.textContent===${JSON.stringify(name)})`);
async function select(name, value) {
  const index = await evaluate(`(() => { const label=[...document.querySelectorAll('label')]
    .find(e=>e.querySelector(':scope > span')?.textContent===${JSON.stringify(name)});
    return [...document.querySelectorAll('select')].indexOf(label?.querySelector('select')); })()`);
  assert(index >= 0, `缺少筛选控件：${name}`);
  return command('locator', JSON.stringify({ steps: [
    { m: 'locator', args: ['select'] }, { m: 'nth', args: [index] },
  ], action: { m: 'selectOption', args: [value] } }));
}
async function wait(js) {
  for (let n = 0; n < 100; n++) {
    if (await evaluate(js)) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.fail(`等待页面状态超时：${js}`);
}
const state = () => evaluate(`(() => { const p = document.querySelector('.tag-picker-trigger[aria-label="题目标签"]').parentElement; return {
  open: !p.panel.hidden, value: p.value, expanded: p.trigger.getAttribute('aria-expanded'),
  focusTrigger: document.activeElement === p.trigger, focusFirst: document.activeElement === p.inputs[0].input,
}; })()`);
async function layout(expectedWidth) {
  const data = await evaluate(`(() => { const p=document.querySelector('.tag-picker-trigger[aria-label="题目标签"]').parentElement;
    const controls=[p.trigger,...p.querySelectorAll('.tag-picker-option, .tag-picker-actions button')];
    return {width:innerWidth,scroll:document.documentElement.scrollWidth,
      targets:controls.map(e=>{const r=e.getBoundingClientRect();return {w:r.width,h:r.height,x:r.x,right:r.right}})}; })()`);
  assert.equal(data.width, expectedWidth, '必须在请求的真实 CSS 视口宽度验收');
  assert(data.scroll <= expectedWidth, JSON.stringify(data));
  assert(data.targets.every(r=>r.h>=44 && r.w>=44 && r.x>=0 && r.right<=expectedWidth), JSON.stringify(data));
  return data;
}

try {
  await command('goto', origin);
  await wait(`location.origin===${JSON.stringify(origin)} && !!document.querySelector('main')`);
  await evaluate(`(async()=>{await fetch('/api/auth/logout',{method:'POST'});location.hash='/login';return true})()`);
  await command('reload');
  await wait(`!!document.querySelector('input[name="employee_no"]')`);
  assert((await command('read')).includes('用户名'));
  await act('input[name="employee_no"]', 'fill', username);
  await act('input[name="password"]', 'fill', password);
  await act('button[type="submit"]', 'click');
  await wait(`document.getElementById('main-nav')?.children.length > 0 && !!document.querySelector('.plan, .onboard')`);
  const me = await evaluate(`(async()=> (await fetch('/api/auth/me')).json())()`);
  assert.equal(me.authorization, null, '验收账号必须无人员授权');

  // 1. 设置考试范围：只列重点 / 一线，其余收进「更多」；子专业单选、默认配电带电，实时显示范围。
  await command('viewport', '1280', '900');
  await command('goto', `${origin}/#/?setup=1`);
  await wait(`!!document.querySelector('.onboard [aria-label="人员题库"] .choice')`);
  const choices = (label) => evaluate(`[...document.querySelectorAll('.onboard [aria-label="${label}"] .choice')].map(e=>e.textContent)`);
  assert.deepEqual(await choices('人员题库'), ['重点人员', '一线人员']);
  assert.deepEqual(await choices('其他人员题库'), ['专业管理人员', '领导人员']);
  assert.equal(await evaluate(`document.querySelectorAll('.onboard [aria-label="人员题库"] small').length`), 0, '人员选项不配说明文字');
  await pointerClick(byText('.onboard .choice', '重点人员'));
  await wait(`document.querySelector('.onboard .scope-sum').textContent.includes('18 个题库文件 · 共 920 题')`);
  assert.deepEqual(await choices('配电安规'), ['配电一次运检', '配电二次运检', '配电带电', '配网调控', '配电电缆', '配电施工']);
  assert.deepEqual(await evaluate(`[...document.querySelectorAll('.onboard .choice[aria-pressed="true"]')].map(e=>e.textContent)`), ['重点人员', '配电带电']);
  await pointerClick(byText('.onboard .choice', '一线人员'));
  await wait(`document.querySelector('.onboard .scope-sum').textContent.includes('17 个题库文件 · 共 899 题')`);
  await pointerClick(byText('.onboard button', '保存'));
  await wait(`!!document.querySelector('.plan') && document.querySelector('.plan').textContent.includes('一线人员 · 配电带电')`);
  assert((await command('read')).includes('17 个题库文件、899 道题'));

  // 2. 题库页：一行一个题库文件，「我的考试范围」分必考 / 专业，其余标注不在范围。
  await command('goto', `${origin}/#/bank`);
  await wait(`!!document.querySelector('.bank-list tbody tr:not(.grp)')`);
  const rows = () => evaluate(`[...document.querySelectorAll('.bank-list tbody tr')].map(e=>e.classList.contains('grp')?'#'+e.textContent:e.querySelector('.code')?.textContent).filter(Boolean)`);
  assert.deepEqual(await rows(), ['#必考 · 一线人员题库（16 个文件，745 题）', '1', '5', '8', '15', '18', '19', '21', '22', '23', '24', '30-1', '37', '43', '45', '46', 'Z',
    '#专业 · 配电带电（1 个文件，155 题）', '30-4', '#专项（不另计题量）']);
  await pointerClick(byText('.seg button', '其他题库文件'));
  await wait(`document.querySelector('.bank-list tbody tr.grp').textContent.includes('不在你的考试范围')`);
  assert(!(await rows()).includes('30-4') && (await rows()).includes('4'), '其他题库文件不含范围内文件，含重点人员版本 4 号');
  await pointerClick(byText('.seg button', '我的考试范围'));
  await wait(`!!${byText('.bank-list button', '只练保命题')} && !${byText('.bank-list button', '只练保命题')}.disabled`);
  await pointerClick(byText('.bank-list button', '只练保命题'));
  await wait(`location.hash.includes('scope_mode=scope') && !!document.querySelector('.question-card')`);
  console.log('PASS 范围设置（一线 17 文件 899 题 / 重点 18 文件 920 题）、题库按文件分组、按范围练习保命题');

  // 3. 高级筛选（自由组合）的标签菜单：手机端交互与布局。
  await command('goto', `${origin}/#/bank`);
  await wait(`!!document.querySelector('details.disclosure')`);
  await evaluate(`(()=>{const d=document.querySelector('details.disclosure');d.open=true;d.dispatchEvent(new Event('toggle'));return true})()`);
  await wait(`!!document.querySelector('exam-tag-picker') && !document.querySelector('form button[type="submit"]').disabled`);
  const measurements = [];
  for (const width of [320, 390]) {
    await command('viewport', String(width), '844', '--mobile');
    await button('清空筛选');
    // 题数统计结束后再量高度：「正在统计」与结果文案在窄屏下行数不同。
    await wait(`!document.querySelector('form [role="status"]').textContent.includes('正在')`);
    for (const title of ['专业', '题目来源', '题目标签']) {
      const before = await evaluate(`document.querySelector('form').getBoundingClientRect().height`);
      await act(`form:not(.self-test-form) .tag-picker-trigger[aria-label="${title}"]`, 'click');
      const overlay = await evaluate(`(()=>{const p=document.querySelector('form:not(.self-test-form) .tag-picker-trigger[aria-label="${title}"]').parentElement;
        const r=p.panel.getBoundingClientRect(),v=visualViewport;return {position:getComputedStyle(p.panel).position,
          height:document.querySelector('form').getBoundingClientRect().height,left:r.left,right:r.right,top:r.top,bottom:r.bottom,
          viewportLeft:v?.offsetLeft||0,viewportTop:v?.offsetTop||0,viewportWidth:v?.width||innerWidth,viewportHeight:v?.height||innerHeight};})()`);
      assert.equal(overlay.position, 'fixed', `${title}必须悬浮`);
      assert.equal(overlay.height, before, `${title}展开不能撑高表单`);
      assert(overlay.left >= overlay.viewportLeft && overlay.right <= overlay.viewportLeft + overlay.viewportWidth, JSON.stringify(overlay));
      assert(overlay.top >= overlay.viewportTop && overlay.bottom <= overlay.viewportTop + overlay.viewportHeight, JSON.stringify(overlay));
      await button('完成');
    }
    await act('.tag-picker-trigger', 'click');
    measurements.push(await layout(width));
    // 全部标签选中时摘要很长，触发按钮仍需保持单行且不溢出。
    const codes = await evaluate(`document.querySelector('.tag-picker-trigger[aria-label="题目标签"]').parentElement.inputs.map(e=>e.code)`);
    for (const code of codes) await act(`.tag-picker input[value="${code}"]`, 'check');
    assert.equal((await state()).value.length, codes.length);
    assert.equal((await state()).open, true);
    await layout(width);
    await button('取消');
    assert.deepEqual((await state()).value, []);
    await act('.tag-picker-trigger', 'click');
    await act('.tag-picker input[value="protected"]', 'check');
    await act('.tag-picker input[value="required"]', 'check');
    assert.deepEqual((await state()).value, ['protected', 'required']);
    assert.equal((await state()).open, true, '勾选必须保持展开');
    assert.equal((await state()).expanded, 'true');
    await button('完成');
    assert.equal((await state()).open, false);
    assert.equal((await state()).focusTrigger, true);
    await act('.tag-picker-trigger', 'click');
    await button('清空');
    assert.deepEqual((await state()).value, []);
    assert.equal((await state()).open, true);
    await button('取消');
    assert.deepEqual((await state()).value, ['protected', 'required']);
    assert.equal((await state()).focusTrigger, true);
    await act('.tag-picker-trigger', 'press', 'ArrowDown');
    assert.equal((await state()).focusFirst, true);
    await command('cua', 'keypress', 'Space');
    assert.deepEqual((await state()).value, ['required']);
    await act('.tag-picker input[value="protected"]', 'press', 'Escape');
    assert.equal((await state()).open, false);
    assert.equal((await state()).focusTrigger, true);
    await act('.tag-picker-trigger', 'click');
    await button('清空');
    await button('完成');
    assert.deepEqual((await state()).value, []);
    await act('.tag-picker-trigger', 'click');
    await command('cua', 'click', '1', '1');
    assert.equal((await state()).open, false, '外部点击必须关闭');
    await act('.tag-picker-trigger', 'press', 'ArrowDown');
    for (let n=0; n<13; n++) await command('cua', 'keypress', 'Tab');
    await wait(`!document.querySelector('.tag-picker-trigger[aria-label="题目标签"]').parentElement.contains(document.activeElement)`);
    assert.equal((await state()).open, false);
    assert.equal((await state()).focusTrigger, false);
    console.log(`PASS ${width}px：多选保持展开、取消回退、清空、完成、Esc、外点、键盘和焦点、44px、无横向溢出`);
  }
  await act('form:not(.self-test-form) select[aria-label="人员题库"]', 'selectOption', '一线人员');
  await act('.tag-picker-trigger', 'click');
  await act('.tag-picker input[value="protected"]', 'check');
  await button('完成');
  const fileId = await evaluate(`document.querySelector('.tag-picker-trigger[aria-label="题目来源"]').parentElement.inputs[0].code`);
  await act('form:not(.self-test-form) .tag-picker-trigger[aria-label="题目来源"]', 'click');
  await act(`form:not(.self-test-form) exam-tag-picker input[value="${fileId}"]`, 'check');
  await button('完成');
  await wait(`!document.querySelector('form [role="status"]').textContent.includes('正在')`);
  const expected = await evaluate(`(async()=>{const url=new URL('/api/practice/filters',location.origin);
    url.searchParams.set('person_category','一线人员');url.searchParams.set('tags','protected');
    url.searchParams.set('source_file_ids',${JSON.stringify(fileId)});return (await (await fetch(url)).json()).total})()`);
  assert((await evaluate(`document.querySelector('form [role="status"]').textContent`))
    .includes(expected ? `匹配 ${expected} 道题` : '没有符合条件'));
  await button('清空筛选');

  // 4. 按考试范围模拟考试：100 题，范围内 19 道标黄必答题每次都在卷内。
  await command('goto', `${origin}/#/mock`);
  await wait(`!!${byText('button', '开始考试')} && !${byText('button', '开始考试')}.disabled`);
  assert((await command('read')).includes('一线人员 · 配电带电'));
  await pointerClick(byText('button', '开始考试'));
  await wait(`location.hash.startsWith('#/exam/') && !!document.querySelector('.timer')`);
  assert(!(await command('read')).includes('非正式'));
  const attempt = await evaluate(`(async()=> (await fetch('/api/exams/'+location.hash.split('/').pop())).json())()`);
  assert.equal(attempt.person_category, '一线人员');
  assert.equal(attempt.exam_mode, 'self_service');
  assert.equal(attempt.paper_type, 'mock');
  assert.equal(attempt.questions.length, 100);
  assert.equal(attempt.questions.filter((q) => q.is_required).length, 19, '必须带上 19 道标黄必答题');
  await button('交卷');
  await wait(`!!document.querySelector('.result-summary')`);
  assert.equal(await evaluate(`document.querySelector('.score').textContent`), '0');
  assert(!(await command('read')).includes('非正式'));
  await act('a[href="#/history"]', 'click');
  await wait(`document.body.innerText.includes('模拟考试') && !document.querySelector('.loading')`);
  assert(!(await command('read')).includes('非正式'));
  console.log('PASS 按考试范围 100 题开考（含 19 道必答题）、交卷计分和模拟考试记录');
  console.log(JSON.stringify(measurements));
} finally {
  close();
}
