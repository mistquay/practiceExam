# Design

题库练习与考试的视觉与交互规范。实现以 `static/style.css` 为准，本文件记录不能从代码一眼看出的决定。产品事实见 `PRODUCT.md`。

## 视觉语言

- **场地**：浅蓝底色 `--bg` + 三团柔和光晕（蓝、青、紫），`background-attachment: fixed`。
- **面板**：半透明白 `--panel`（80%）+ 近白描边 `--panel-edge` + 柔和下沉阴影，圆角 20px（`--radius-lg`）。卡片按角色使用，不嵌套卡片。
- **深色胶囊 = 当前位置**：`--nav` 深墨蓝。用于主导航选中项、管理子标签选中项、分类栏选中项、题号「当前题」、继续练习按钮、底部组合操作条。不用于装饰。
- **毛玻璃**：只用在顶栏/侧栏与底部组合操作条；不支持 `backdrop-filter` 时退回半透明纯色（内网旧机器性能）。
- **按钮**全部胶囊形；主按钮 `--primary` 蓝，次按钮白底描边，幽灵按钮无底。

## 颜色

| Token | 用途 |
|---|---|
| `--primary` | 主操作、选中、练习中进度 |
| `--ok` / `--ok-ink` / `--ok-soft` | 已掌握、答对、保命题标签 |
| `--warn` / `--warn-ink` / `--warn-soft` | 正确率低于 70%、需加强、错题入口 |
| `--bad` / `--bad-ink` / `--bad-soft` | 答错、危险操作 |
| `--todo` | 未练（进度条底色） |
| `--t-single/multi/judge/short` | 题型构成条：单选/多选/判断/简答 |

语义色只在承载含义时出现。暗色模式（跟随系统）只覆盖 token，组件规则里不写只适用一种主题的字面颜色。

## 字体

- 中文：系统字体栈（HarmonyOS Sans SC → MiSans → 苹方 → 微软雅黑）。
- 数字：Manrope（`static/fonts/manrope-latin.woff2`，自托管，OFL 许可见同目录），等宽数字。用于统计数字、题号、计时、成绩、表格。
- 题干 1.06rem / 行高 1.85；正文 15px（窄屏 16px）。

## 布局与导航

- 内容最大宽 1280px；侧边留白 `max(16px, safe-area)`。
- **导航位置可切换**（宽屏 ≥1024px）：顶部胶囊 或 左侧竖栏（232px，带图标）。选择存本机 `localStorage["practice-exam:nav-position"]`，`index.html` 在首帧前恢复。窄屏固定顶部导航，导航行横向滚动。
- 吸顶元素统一用 `--sticky-top`（顶部导航 92px / 左侧导航 16px / 窄屏 8px）。
- **页面内的 fixed 浮层（抽屉、遮罩、底部操作条、悬浮提示）必须挂到 `document.body`**，并在视图销毁时移除：页面容器有入场动画，会成为 fixed 元素的定位参照，且其层叠上下文压不过顶栏。

## 图标

自绘描边 SVG，做成 CSS 遮罩：`<span class="icon" data-icon="名称">`，颜色跟随文字。不用 emoji 或字符充当图标。已有：home、bank、exam、wrong、records、history、admin、layout-side、layout-top、logout、star、close、arrow、redo、shield、plus、shuffle。

## 关键组件

- **大纲进度条**（学习台标志元素）：每个科目一段，宽度按题量，填充按已练比例；颜色：已掌握（全部练过且正确率 ≥85%）绿、练习中蓝、正确率 <70% 橙、未练灰。判定在 `static/components/progress.js`，学习台和题库卡片共用。
- **科目卡片**：复选框（加入组合）+ 标题按钮（点击区铺满卡片，打开详情抽屉）+ 题量 + 保命题数 + 题型构成条 + 进度。
- **分段控件 `.seg`**：按钮组，`aria-pressed` 表示选中。
- **选项胶囊 `.chip`**：可多选，`aria-pressed`。
- **抽屉 `.drawer`**：右侧滑出，Esc/遮罩关闭，焦点在抽屉内循环、关闭后归还。

## 交互约定

- 题量与进度按「人员版本」统计：同一科目在不同人员目录里题目不同，按人员筛选时用该人员版本，否则用「我的方向」的人员版本。
- 练习页键盘：A–H / 1–8 选择选项，Enter 提交 / 下一题，←/→ 切题；输入框内不拦截，焦点在单选框上时方向键留给浏览器原生切换。
- 触屏可点控件 ≥44px；所有动效尊重 `prefers-reduced-motion`。
