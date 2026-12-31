import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sourcePath = path.join(root, 'packages/dsh-plugin/client.js');
const source = fs.readFileSync(sourcePath, 'utf8');
{
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'packages/dsh-plugin/package.json'), 'utf8'));
  const zh = JSON.parse(fs.readFileSync(path.join(root, 'packages/dsh-plugin/locale/zh.json'), 'utf8')).meta.description;
  const en = JSON.parse(fs.readFileSync(path.join(root, 'packages/dsh-plugin/locale/en.json'), 'utf8')).meta.description;
  assert.ok(manifest.description.length <= 220 && zh.length <= 220 && en.length <= 620,
    'Plugin cards should use a short summary instead of the former long feature dump');
  assert.ok(zh.includes('整理组学数据分析过程中堆积的大量数据集文件')
    && zh.includes('极大程度上降低了用户与Agent的访问和取用成本')
    && zh.includes('可视化浏览和管理本地组学数据集') && zh.includes('回收站')
    && en.includes('organize the large number of dataset files') && en.includes('recycle-bin recovery')
    && !zh.includes('缓存优先快速进入') && !manifest.description.includes('拒绝重复归属'),
    'Plugin descriptions should explain everyday user value concisely');
}

// Theme-adaptive colors: the light DSH aliases are too faint for this dense panel.
for (const oldToken of [
  'var(--dsw-alias-label-secondary)',
  'var(--dsw-alias-bg-layer-2)',
  'var(--dsw-alias-border-l1)',
  'var(--dsw-alias-border-l2)',
]) {
  assert.equal(source.includes(oldToken), false, `client CSS must not fall back to low-contrast ${oldToken}`);
}
for (const token of [
  '--od-label-secondary: color-mix(',
  '--od-surface-subtle: color-mix(',
  '--od-border-subtle: color-mix(',
  '--od-border-strong: color-mix(',
]) {
  assert.ok(source.includes(token), `missing theme-adaptive token ${token}`);
}
assert.match(source, /\.od-detail-nav \{[^}]*border-bottom:/, 'detail navigation row should own the divider');
assert.match(source, /\.od-detail-nav \.od-detail-tabs \{[^}]*flex: 1/, 'tabs should share the detail navigation row');
assert.match(source, /\.od-detail-tabs[^}]*overflow-x: auto/, 'narrow detail tabs should scroll instead of covering the batch action');
assert.match(source, /@media \(hover: none\), \(pointer: coarse\) \{\s*\.od-libtab-edit \{ opacity: 1; pointer-events: auto; \}/,
  'touch devices need a visible library rename control');
assert.match(source, /className: 'od-aboutbtn'/, 'title row should include the About button');
assert.ok(source.includes("'aria-label': '关于 OmicsDS'"), 'About button needs an accessible name');
assert.ok(source.includes("className: `od-modal od-modal-about${aboutView === 'thanks' ? ' od-modal-thanks' : ''}`"), 'About modal semantics should remain present');
assert.ok(source.includes("'aria-labelledby': 'od-about-title'"), 'About modal needs a labelled dialog title');
assert.match(source, /\.od-modal-about \{ width: min\(420px, 100%\);/, 'About modal should stay compact');
assert.match(source, /\.od-aboutbtn \{[^}]*position: relative;[^}]*overflow: visible;[^}]*width: 21px;[^}]*height: 21px;[^}]*border: 0;[^}]*border-radius: 5px;/, 'About button should be 3/4 of its former 28px size, borderless and allow the hat to overflow');
assert.ok(source.includes('.od-aboutbtn .od-abouticon { display: block; width: 11.25px; height: 11.25px; flex: none; }'), 'About icon should scale down to 3/4 with the button');
assert.ok(source.includes('function AboutSantaHat()') && source.includes("className: 'od-aboutbtn-hat'") && source.includes('h(InfoIcon), aboutEggClicked ? null : h(AboutSantaHat)'), 'About button should wear a clickable Christmas hat only until the egg button is first clicked');
assert.ok(source.includes('@keyframes od-abouthat-sway')
  && /\.od-aboutbtn-hat \{[^}]*position: absolute;[^}]*top: -16px;[^}]*right: -4px;[^}]*width: 27px;[^}]*height: 23px;[^}]*transform: rotate\(-4deg\);[^}]*animation: od-abouthat-sway/.test(source)
  && source.includes("viewBox: '0 0 40 36'") && source.includes('@keyframes od-abouthat-sway { 0%, 100% { transform: rotate(-6deg) translateY(0); } 50% { transform: rotate(-1deg) translateY(-1px); } }')
  && source.includes("cx: '20', cy: '4.2', r: '4'")
  && source.includes('.od-aboutbtn:hover .od-aboutbtn-hat, .od-aboutbtn:focus-visible .od-aboutbtn-hat { animation-duration: 1.15s; }'),
  'Christmas hat should perch on the About button with a gentle sway that livens on hover/focus');
assert.ok(source.includes(', .od-aboutbtn-hat, .od-tipbtn-shine::after'), 'Reduced motion should stop the Christmas hat sway');
assert.ok(source.includes("const ABOUT_EGG_CLICKED_KEY = 'omicsds.thanksEggClicked';")
  && source.includes('function readAboutEggClicked()') && source.includes('function writeAboutEggClicked()')
  && source.includes('const [aboutEggClicked, setAboutEggClicked] = React.useState(readAboutEggClicked);')
  && source.includes('onClick: openThanksEgg'),
  'About hat dismissal should persist separately from the snow switch in local storage');
const openThanksEggSource = source.slice(source.indexOf('const openThanksEgg = React.useCallback'), source.indexOf('const backToAbout = React.useCallback'));
assert.ok(openThanksEggSource.includes('writeAboutEggClicked();') && openThanksEggSource.includes('setAboutEggClicked(true);')
  && openThanksEggSource.includes("openAboutView('thanks');") && openThanksEggSource.includes('}, [openAboutView]);'),
  'First click on the rounded egg button should persist dismissal, hide the hat immediately and open the thanks page');
assert.ok(source.includes("window.localStorage.getItem(ABOUT_EGG_CLICKED_KEY) === '1'")
  && source.includes("|| window.localStorage.getItem(SNOW_EGG_STORAGE_KEY) === '1'"),
  'Prior use of the snow switch (only reachable through the egg button) should also count as an egg click for hiding the hat');
assert.ok(source.includes('useDialogFocus(Boolean(aboutOpen), aboutDialogRef)'), 'About modal needs focus trapping');
assert.ok(source.includes('ABOUT_HEALTH_TIMEOUT_MS = 5000'), 'About health lookup should have a short timeout');
assert.ok(source.includes("api('/health', { signal: request.signal })"), 'About health lookup should cancel on close');
assert.ok(source.includes('writeAutoOpenCheckedRef.current || aboutOpen'), 'pending-write auto-open should not stack over About');
assert.ok(source.includes("本地组学数据管理库"), 'About tagline should describe the local data library');
assert.ok(source.includes("'od-about-linkbtn'"), 'About page should render compact link buttons');
assert.match(source, /\.od-about-linkbtn \{[^}]*border: 0;/, 'Placeholder About buttons must be borderless');
assert.match(source, /\.od-about-links \{[^}]*width: min\(176px, 100%\)/, 'About buttons should be narrower than the old full-width stack');
assert.ok(source.includes("'隐私声明'"), 'About page should use the label 隐私声明');
assert.ok(source.includes("'产品介绍'") && source.includes("'使用教程'") && source.includes("'管理理念'") && source.includes("'运行逻辑'"), 'Product introduction page should cover philosophy, logic, and tutorial');
assert.ok(source.includes('我们的目的是让生物医学科研人员能够高效和规范化管理分析过程中的大容量组学数据，告别杂乱且爆满的硬盘。'), 'Product introduction should keep the updated purpose statement');
assert.ok(source.includes('Agent协助+本地优先') && source.includes('将数据集解构并整理成可视化、可查询、可追溯的结构化库'), 'Product introduction should describe Agent-assisted local-first management and the structured library');
assert.ok(source.includes('在不影响后续工作的情况下将数据迁移到库中统一管理，解放你的本地工作区'), 'Product introduction should explain migrating data to free the local workspace');
assert.ok(!source.includes('并让不再需要的本地文件能够安全释放'), 'Product introduction should not keep the removed safe-release sentence');
assert.ok(source.includes("'解放工作区："), 'Management philosophy should include freeing the workspace');
assert.ok(!source.includes('以“库”为单位'), 'Running logic should no longer include the removed library-unit bullet');
assert.ok(source.includes("'使用场景'") && source.includes("'整理已有的大量杂乱数据：") && source.includes("'基本流程'"), 'Tutorial should include usage scenarios for existing messy accumulated data and the basic workflow');
assert.ok(source.includes('新数据规范化入库：分析过程中下载或产生的大容量数据，在对话中调用 Skill（/omicsds）即可让 Agent 做规范整理和登记，再进入库中管理。'), 'Tutorial should show the renamed skill invocation command for normalized ingestion');
assert.ok(source.includes('omicsds Skill 约束流程'), 'Product introduction should refer to the renamed skill');
assert.ok(!source.includes('omics-data-steward'), 'About page should not reference the old skill name');
assert.ok(source.includes("aboutView === 'license' ? '版本与许可'") && source.includes("h('p', { className: 'od-about-lead' }, 'GNU General Public License v3.0 or later')"), 'About page should open a version and license subpage with a GPLv3 notice');
assert.ok(source.includes('Copyright (C) 2026 misteel') && source.includes('本程序是自由软件') && source.includes('不附带任何担保') && source.includes('https://www.gnu.org/licenses/gpl-3.0.html'), 'License subpage should include copyright, freedom and warranty notices, and a GPLv3 link');
assert.ok(source.includes("'aria-label': '许可声明'") && source.includes("'data-about-action': 'license'") && source.includes("onClick: () => openAboutView('license')") && source.includes("}, '许可')"), 'A separate license button should open the license subpage');
assert.ok(source.includes("'data-about-action': 'version'") && source.includes("className: 'od-about-pair od-about-versionrow'"), 'Version button should stay in its own row beside the new license button');
assert.ok(!source.includes("openAboutView('license', 'version')"), 'Version button should not be reused for the license subpage');
assert.ok(!source.includes('- MIT'), 'About page should not display the old MIT label');
assert.ok(source.includes("introTab === 'tutorial' ? introTutorial : introConcept") && source.includes("setIntroTab('tutorial')") && source.includes("setIntroTab('concept')"), 'Product introduction and tutorial should be switchable with buttons');
assert.ok(!source.includes("openAboutView('tutorial')"), 'Tutorial should live inside the product introduction page, not as a separate About entry');
assert.ok(source.includes("'问题反馈'") && source.includes("'功能建议'") && source.includes("'其他'"), 'Feedback form should offer feedback kinds');
assert.ok(source.includes('onSubmit: submitFeedback'), 'Feedback form should submit through its handler');
assert.ok(source.includes('通过 GitHub Issue 提交') && source.includes('给开发者发邮件'), 'Feedback form should offer GitHub Issue and email actions');
assert.ok(!source.includes('页面无法打开？') && !source.includes('复制反馈内容') && !source.includes('od-about-copyline'), 'Feedback form should not show the removed copy fallback line');
assert.ok(source.includes('OmicsDS 不会上传你的本地数据内容。'), 'Privacy view should state that local data is not uploaded');
assert.ok(source.includes('OmicsDS Skill 和 CLI 协助 Agent 进行本地查询、数据下载、整理和规范录入'), 'Privacy view should describe the Skill/CLI role accurately');
assert.ok(source.includes('请查阅具体 API 提供方的说明'), 'Privacy view should point to API providers for their policies');
assert.ok(source.includes("h('li', null, '插件内的下载链接在录入时由 Agent 整理，OmicsDS 只负责解析并下载数据。')"), 'Downloaded-link provenance should be a bullet under the networking section');
assert.ok(!source.includes("h('p', null, '插件内的下载链接在录入时由 Agent 整理"), 'Privacy view should not keep the old standalone link paragraph');
assert.ok(!source.includes('点击“联系开发者”只会把开发者邮箱复制到本机剪贴板'), 'Privacy view should not keep the old email-copy bullet');
assert.ok(source.includes('可在打开的链接中上传视频或图片以帮助我们快速定位问题'), 'Feedback form should point users to attach media in the opened link');
assert.ok(!source.includes('联系方式（可选）') && !source.includes('feedbackContact'), 'Feedback form should not collect a reporter contact');
assert.ok(!source.includes('feedbackConsent') && !source.includes('我确认反馈中不包含') && !source.includes('od-about-consent') && !source.includes('请先确认反馈中不包含'), 'Feedback form should not ask for the removed sensitive-information confirmation');
assert.ok(!source.includes('由 OmicsDS 关于页预填'), 'Feedback body should not include the removed footer statement');
assert.ok((source.match(/className: 'od-about-pair(?: od-about-versionrow)?'/g) || []).length === 3 && /\.od-about-pair \{[^}]*display: flex/.test(source), 'Version/license, intro/GitHub, and privacy/feedback should each share one row');
{
  const homeSource = source.slice(source.indexOf('const aboutHome ='), source.indexOf('const privacyView ='));
  assert.ok(homeSource.indexOf("'产品介绍'") < homeSource.indexOf("'GitHub 仓库'")
    && homeSource.indexOf("'GitHub 仓库'") < homeSource.indexOf("'隐私声明'")
    && homeSource.indexOf("'隐私声明'") < homeSource.indexOf("'问题反馈'"), 'Home entries should be ordered intro + GitHub repository, then privacy + feedback');
}
assert.ok(source.includes("className: 'od-about-contactrow'"), 'Contact developer should pair the button with a compact tip button');
assert.ok(source.indexOf("'GitHub 仓库'") < source.indexOf('od-about-contactrow')
  && source.indexOf('od-about-contactrow') < source.indexOf("'联系开发者'"), 'Tip button should sit right of contact developer, below the GitHub repository link');
assert.ok(source.includes("'GitHub 仓库'") && source.includes('href: aboutUrls.repository'), 'Repository entry should be named as a GitHub repository link');
assert.ok(source.includes("className: 'od-about-tipbtn'") && source.includes("'aria-label': '赞赏支持'")
  && source.includes('h(TipSleighIcon)') && source.includes('od-tipbtn-spark-a') && source.includes('od-tipbtn-shine')
  && !source.includes('TipGemIcon') && !source.includes('od-tipbtn-gem'), 'Developer row should show the decorated Santa sleigh tip button');
assert.ok(!source.includes('HeartIcon') && !source.includes("title: '赞赏支持'"), 'Tip button should have no heart or hover tooltip');
assert.match(source, /\.od-about-tipbtn \{[^}]*background: linear-gradient/, 'Tip button should have a jewel background');
assert.match(source, /\.od-about-tipbtn::before \{[^}]*background: conic-gradient/, 'Tip button should have an iridescent rim');
const tipButtonCss = source.slice(source.indexOf('@keyframes od-tipbtn-breathe'), source.indexOf('.od-tipbtn-spark-c'));
const tipButtonRules = tipButtonCss.split('\n').filter((line) => line.includes('.od-about-tipbtn'));
assert.ok(!source.includes('od-tipbtn-spin') && !tipButtonRules.some((line) => line.includes('rotate(')), 'Tip button container should not spin');
const sleighIconSource = source.slice(source.indexOf('function TipSleighIcon'), source.indexOf('const THANKS_CREDITS'));
assert.ok(source.includes('function TipReindeer') && (sleighIconSource.match(/h\(TipReindeer/g) || []).length === 2, 'Santa sleigh should have two reindeer');
assert.ok(source.includes('function TipSleighLeg') && source.includes('od-tipbtn-leg-a') && source.includes('od-tipbtn-leg-b') && source.includes('@keyframes od-tipbtn-gallop-a') && source.includes('@keyframes od-tipbtn-gallop-b'), 'Reindeer legs should animate');
assert.ok(source.includes('function TipTree') && (sleighIconSource.match(/h\(TipTree/g) || []).length === 2 && sleighIconSource.includes('od-tipbtn-snowflake') && source.includes('@keyframes od-tipbtn-snowfall') && sleighIconSource.includes('od-tipbtn-star'), 'Sleigh scene should include Christmas trees, snow and stars');
assert.match(source, /\.od-tipbtn-scene \{[^}]*overflow: hidden;/, 'Sleigh animation should stay inside the icon');
assert.match(source, /\.od-tipbtn-scene \{[^}]*border-radius: 8px;[^}]*overflow: hidden;/, 'Sleigh scene should be clipped to the button interior');
assert.match(source, /\.od-tipbtn-sleigh-run \{[^}]*animation: od-tipbtn-sleigh-ride/, 'Tip button should run the Santa sleigh animation');
assert.ok(source.includes('@keyframes od-tipbtn-sleigh-ride') && source.includes('26% { transform: translate(8px, 0); opacity: 1; }') && source.includes('58% { transform: translate(8px, 0); opacity: 1; }'), 'Santa sleigh should pause at the center');
assert.match(source, /\.od-tipbtn-shine \{[^}]*overflow: hidden;/, 'Tip button shine should be clipped inside the button');
assert.match(source, /\.od-tipbtn-shine::after \{[^}]*animation: od-tipbtn-shine/, 'Tip button should have a shine sweep');
assert.match(source, /\.od-tipbtn-spark-a \{[^}]*top: -5px;[^}]*right: -6px;/, 'Spark decorations should extend beyond the button bounds');
assert.ok(source.includes("aboutView === 'tip' ? '赞赏支持'") && source.includes("aboutView === 'thanks' ? '致用户'")
  && source.includes('onClick: openThanksEgg'), 'Christmas button should open the 致用户 subpage first');
const thanksSource = source.slice(source.indexOf('const thanksView ='), source.indexOf('const tipQr = tipQrSelection'));
const aboutModalStart = source.indexOf('const aboutModal = aboutOpen ?');
const aboutModalSource = source.slice(aboutModalStart, source.indexOf('if (!state.catalog && state.loading) {', aboutModalStart));
assert.ok(aboutModalSource.includes("aboutView === 'thanks' ? 'od-modal-head od-thanks-head' : 'od-modal-head'")
  && aboutModalSource.includes("className: 'od-thanks-headtools'")
  && aboutModalSource.includes("h(BackButton, { buttonRef: aboutBackRef, onClick: backToAbout }, '返回关于')")
  && aboutModalSource.indexOf("h(BackButton, { buttonRef: aboutBackRef, onClick: backToAbout }, '返回关于')") < aboutModalSource.indexOf("role: 'switch'"),
  'Thanks header should place 返回关于 at the old title position with the small switch right beside it');
assert.ok(aboutModalSource.includes("h('h2', { className: 'od-thanks-sr', id: 'od-about-title' }, aboutViewTitle)")
  && !thanksSource.includes('buttonRef: aboutBackRef') && !thanksSource.includes('返回关于'),
  'Thanks page should remove the visible 致用户 header title and keep only an accessible dialog label');
assert.ok(source.includes('const [snowEggOn, setSnowEggOn] = React.useState(readSnowEggOn);')
  && aboutModalSource.includes("role: 'switch', 'aria-checked': snowEggOn ? 'true' : 'false'")
  && aboutModalSource.includes("'aria-label': '下雪彩蛋开关'")
  && aboutModalSource.includes('setSnowEggOn((on) => {') && aboutModalSource.includes('writeSnowEggOn(next);'),
  'Thanks header should include a small default-off snow easter egg switch next to 返回关于');
assert.ok(source.includes('function snowToggleReminder(on)')
  && source.includes("return on ? '已开启下雪彩蛋：建议切换到深色背景，雪花会更明显' : '';")
  && aboutModalSource.includes('const reminder = snowToggleReminder(next);')
  && aboutModalSource.includes('if (reminder) setToast(reminder);')
  && source.includes('打开它再回到插件页，会有一场雪为你慢慢落下；建议切换到深色背景，雪花会更明显。'),
  'Turning on the snow easter egg should remind the user to switch to a dark background, while turning it off stays silent');
const closeAboutSource = source.slice(source.indexOf('const closeAbout = React.useCallback'), source.indexOf('const openAbout = React.useCallback'));
const openAboutSource = source.slice(source.indexOf('const openAbout = React.useCallback'), source.indexOf('const openAboutView = React.useCallback'));
assert.ok(!closeAboutSource.includes('setSnowEggOn(false)') && !openAboutSource.includes('setSnowEggOn(false)'), 'Snow easter egg should stay enabled when returning to the plugin page or reopening About');
assert.ok(source.includes("const SNOW_EGG_STORAGE_KEY = 'omicsds.thanksSnowOn';")
  && source.includes("const SNOW_ELAPSED_STORAGE_KEY = 'omicsds.thanksSnowElapsed';")
  && source.includes('function readSnowEggOn()') && source.includes('function writeSnowEggOn(on)')
  && source.includes('function readSnowElapsed()') && source.includes('function writeSnowElapsed(seconds)'),
  'Snow switch and accumulation time should persist in local storage across plugin view switches');
const snowLayerSource = source.slice(source.indexOf('function SnowLayer('), source.indexOf('function ThanksButtonSnow()'));
assert.ok(source.includes('function SnowLayer({ paused = false })')
  && snowLayerSource.includes("const root = canvas.closest('.od-root');")
  && snowLayerSource.includes("canvas.getContext('2d')")
  && snowLayerSource.includes("root.addEventListener('scroll', onScroll, true)")
  && snowLayerSource.includes('new ResizeObserver(')
  && snowLayerSource.includes('requestAnimationFrame(frame)'),
  'Snow easter egg should run a viewport-clipped canvas snow simulation bound to the plugin root');
assert.ok(snowLayerSource.includes('const CONTROL_SELECTOR =') && snowLayerSource.includes('const TEXT_SELECTOR =') && snowLayerSource.includes('const PANEL_SELECTOR =')
  && snowLayerSource.includes('document.createRange()') && snowLayerSource.includes('getClientRects()')
  && snowLayerSource.includes("ensureState(el, 'text'") && snowLayerSource.includes("ensureState(el, 'control'") && snowLayerSource.includes("ensureState(el, 'panel'")
  && snowLayerSource.includes('let elapsed = readSnowElapsed();')
  && snowLayerSource.includes('hit.st.bonus = Math.min(0.35, hit.st.bonus + hit.st.hitGain)')
  && snowLayerSource.includes('const amount = Math.min(1, elapsed * s.st.rate + s.st.bonus);')
  && snowLayerSource.includes('elapsed += dt;') && snowLayerSource.includes('writeSnowElapsed(elapsed);')
  && snowLayerSource.includes('if (readSnowEggOn()) writeSnowElapsed(elapsed);')
  && snowLayerSource.includes('drawCap(surfaces[i])') && snowLayerSource.includes('drawFlake(snowflakes[i])'),
  'Snow should accumulate gradually on buttons, text lines and panels from persisted elapsed time, boosted by landing flakes');
assert.ok(snowLayerSource.includes('if (now - lastPaint < 32) return;') && snowLayerSource.includes('dpr = Math.min(1.5, window.devicePixelRatio || 1);')
  && snowLayerSource.includes('now - lastScan > 1500') && snowLayerSource.includes('const fontSizes = new WeakMap();'),
  'Snow animation should stay light on the renderer: ~30fps, capped pixel ratio, throttled rescans and cached font sizes');
assert.ok(snowLayerSource.includes("const CARD_SELECTOR = '.od-dossier, .od-list, .od-empty, .od-notice, .od-download-pop, .od-menu-pop';")
  && snowLayerSource.includes('const PANEL_SELECTOR = `${CARD_SELECTOR}, .od-tabpanel, .od-section, .od-editor-body, .od-asset, .od-comp, .od-block, .od-row, .od-group`;')
  && snowLayerSource.includes('if (el.parentElement && el.parentElement.closest(CARD_SELECTOR)) continue;')
  && snowLayerSource.includes("if (pausedRef.current) {") && snowLayerSource.includes('surfaces = [];'),
  'Card-like containers (detail dossier, dataset list, empty states, notices, popovers) should only accumulate snow on their outer top edge; all internal elements are excluded and scanning defers until back on the plugin page');
assert.ok(snowLayerSource.includes('new MutationObserver(') && snowLayerSource.includes('mutationObserver.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: [')
  && snowLayerSource.includes('const scanAfterChange = () => {') && snowLayerSource.includes('settleTimer = window.setTimeout(() => {')
  && snowLayerSource.includes('}, 240);') && snowLayerSource.includes('if (settleTimer) window.clearTimeout(settleTimer);')
  && snowLayerSource.includes('if (mutationObserver) mutationObserver.disconnect();'),
  'Snow surfaces should rescan on the next frame and again after the 0.18s reveal animation settles, so caps track view switches immediately and stay aligned');
assert.ok((source.match(/snowEggOn \? h\(SnowLayer, \{ paused: aboutOpen \}\) : null/g) || []).length === 2, 'Plugin root should mount the snow layer only while the easter egg switch is on and pause it behind About');
assert.ok(source.includes('.od-snow-layer { position: absolute; inset: 0; z-index: 30; overflow: hidden; pointer-events: none; }')
  && source.includes('.od-snow-paused { opacity: 0; visibility: hidden; }')
  && source.includes('.od-snow-canvas { display: block; width: 100%; height: 100%; pointer-events: none; }')
  && /\.od-menu-pop \{[^}]*z-index: 35;/.test(source) && /\.od-download-pop \{[^}]*z-index: 40;/.test(source)
  && /\.od-head \{[^}]*position: relative;[^}]*z-index: auto;/.test(source)
  && /\.od-root \{[^}]*position: relative;[^}]*display: flex;/.test(source),
  'Snow overlay should be clipped to the plugin root, sit above plugin UI but below dropdown/download popovers so snow never shows through them, ignore pointer events and pause cleanly');
assert.ok(snowLayerSource.includes("window.matchMedia('(prefers-reduced-motion: reduce)').matches") && source.includes('.od-snow-layer { display: none; }'), 'Reduced motion should disable the snow simulation');
assert.ok(source.includes('.od-thanks-headtools { display: flex; align-items: center; gap: 8px; min-width: 0; }')
  && /\.od-thanks-switch \{[^}]*width: 34px;[^}]*height: 20px;/.test(source)
  && source.includes('.od-thanks-switch-on .od-thanks-switch-knob { transform: translateX(14px);')
  && /\.od-thanks-sr \{ position: absolute;[^}]*clip: rect\(0 0 0 0\);/.test(source),
  'Thanks switch should render as a small toggle with an off default and hidden accessible title');
assert.ok(source.includes("className: `od-modal od-modal-about${aboutView === 'thanks' ? ' od-modal-thanks' : ''}`")
  && /\.od-modal-about\.od-modal-thanks \{[^}]*overflow: visible;/.test(source), 'Thanks view should theme the whole modal window');
assert.ok(thanksSource.includes('h(ThanksDecor)') && !thanksSource.includes('od-thanks-card')
  && thanksSource.includes("className: 'od-thanks-viewport'") && thanksSource.includes("className: 'od-thanks-marquee'") && thanksSource.includes('od-thanks-segment'), 'Thanks page should decorate the whole window around the seamless scrolling credits');
assert.ok(thanksSource.includes('[0, 1].map') && thanksSource.includes('od-thanks-segment-dup') && thanksSource.includes("'aria-hidden': copyIndex === 1 ? 'true' : undefined"), 'Thanks credits should duplicate the segment head-to-tail for a seamless loop');
assert.ok(source.includes('function ThanksDecor') && source.includes('function ThanksGarland') && source.includes('function ThanksBackdrop') && source.includes('function ThanksSantaScene') && source.includes('function ThanksBigReindeer') && source.includes('function ThanksTree') && source.includes('function ThanksSnowDrift') && source.includes('function ThanksGifts')
  && ['od-thanks-snow', 'od-thanks-garland', 'od-thanks-bulb', 'od-thanks-ornament', 'od-thanks-big-tree', 'od-thanks-snowbank-l', 'od-thanks-snowbank-r', 'od-thanks-gifts-r', 'od-thanks-gifts-l', 'od-thanks-snowman', 'od-thanks-aurora', 'od-thanks-sparkle', 'od-thanks-santa-scene', 'od-thanks-deer-leg', 'od-thanks-tree-star', 'od-thanks-ball'].every((name) => source.includes(name)), 'Thanks window should include snow, garlands, ornaments, side trees/snowdrifts/gifts, snowman, aurora, sparkles and big Santa scene');
assert.ok(source.includes('const tiers = [') && source.includes('const snow = [') && source.includes('const balls = [') && source.includes('const dangling = [') && source.includes('const lights = [') && source.includes("strokeDasharray: '5 5'"), 'Side Christmas trees should be detailed with layered branches, snow, ornaments, dangling decorations, lights and candy canes');
assert.ok(!source.includes('ThanksBough') && !source.includes('od-thanks-bough') && !source.includes('ThanksFlyDeer') && !source.includes('od-thanks-sleigh-fly'), 'Side branches and the tiny flying sleigh should be removed');
assert.ok(source.includes('@keyframes od-thanks-fall') && source.includes('@keyframes od-thanks-santa-ride') && source.includes('@keyframes od-thanks-santa-bob') && source.includes('@keyframes od-thanks-deer-gallop-a') && source.includes('@keyframes od-thanks-deer-gallop-b') && source.includes('@keyframes od-thanks-sway') && source.includes('@keyframes od-thanks-bulb') && source.includes('@keyframes od-thanks-bob'), 'Thanks scene should animate snow, big Santa sleigh, reindeer legs, ornaments, lights and gifts');
assert.ok(source.includes('.od-thanks-santa-clip { position: fixed; inset: 0; z-index: 1; overflow: hidden; pointer-events: none; }'), 'Big Santa scene should be clipped to the full interface viewport edges');
assert.ok(source.includes("h('div', { className: 'od-thanks-santa-clip' }, h(ThanksSantaScene))"), 'Big Santa scene should sit inside the full-screen clipping layer');
assert.match(source, /\.od-thanks-santa-scene \{[^}]*top: 50%;[^}]*width: 380px;[^}]*animation: od-thanks-santa-ride 28s linear infinite/, 'Big Santa sleigh should cross the middle of the whole interface');
assert.ok(source.includes('@keyframes od-thanks-santa-ride { from { transform: translateX(-380px); } to { transform: translateX(100vw); } }'), 'Big Santa sleigh should enter at the far left edge and exit at the far right edge of the whole interface');
assert.ok((source.match(/h\(ThanksBigReindeer/g) || []).length === 2, 'Big Santa sleigh should be pulled by two reindeer');
assert.match(source, /\.od-thanks-decor \{[^}]*position: absolute;[^}]*overflow: visible;/, 'Decorations should be allowed to extend beyond the window');
assert.match(source, /\.od-thanks-garland \{[^}]*top: -18px;[^}]*left: -18px;/, 'Garland should hang over the top edge');
assert.match(source, /\.od-thanks-big-tree \{[^}]*bottom: -60px;[^}]*width: 200px;[^}]*height: 286px;/, 'Big side Christmas trees should be enlarged and extend beyond the window');
assert.match(source, /\.od-thanks-big-tree-l \{ left: -96px; \}/, 'Left big tree should be close to the window side');
assert.match(source, /\.od-thanks-big-tree-r \{ right: -96px;/, 'Right big tree should be close to the window side');
assert.match(source, /\.od-thanks-snowbank \{[^}]*bottom: -56px;[^}]*width: 280px;[^}]*height: 140px;/, 'Snowdrifts should be wide and flowing behind the trees');
assert.match(source, /\.od-thanks-snowbank-l \{ left: -256px; \}/, 'Left snowdrift should sit outside the button footprint');
assert.match(source, /\.od-thanks-snowbank-r \{ right: -256px; \}/, 'Right snowdrift should sit outside the button footprint');
assert.match(source, /\.od-thanks-gifts-r \{ right: -146px; bottom: 6px; width: 170px; height: 150px; \}/, 'Right gift cluster should be enlarged outside the button footprint');
assert.match(source, /\.od-thanks-gifts-l \{ left: -126px; bottom: 28px; width: 130px; height: 114px;/, 'Left gift cluster should sit outside the button footprint');
assert.ok(source.includes('function ThanksButtonSnow') && source.includes('od-thanks-btn-snow') && (source.match(/h\(ThanksButtonSnow\)/g) || []).length === 2, 'Both thanks buttons should carry accumulated snow caps');
assert.match(source, /\.od-thanks-btn-snow \{[^}]*top: -8px;[^}]*height: 17px;/, 'Snow caps should pile over the top edge of the buttons');
assert.ok((source.slice(source.indexOf('const flakes = ['), source.indexOf('];', source.indexOf('const flakes = ['))).match(/\[\s*-?\d/g) || []).length >= 41, 'Snowfall should be denser with dozens of flakes');
assert.ok(source.includes('[55, 16, 12.8, -10.9, 0.42, 1]') && source.includes('[13, 15.5, 12.4, -11.2, 0.44, 1]') && source.includes("filter: soft ? 'blur(1.5px)' : undefined") && source.includes('@keyframes od-thanks-fall { 0% { transform: translate3d(0, -24px, 0) rotate(0deg);'), 'Snowfall should use larger, softer flakes and a longer fall');
assert.match(source, /\.od-thanks-snowman \{ position: absolute; left: -178px; bottom: 32px; width: 72px; height: 96px;/, 'Snowman should sit on the left snowdrift');
assert.ok(source.includes('.od-thanks-actions { position: relative; z-index: 2; display: flex; gap: 10px; width: 100%; }'), 'Thanks buttons should keep their full-width position and size');
assert.ok(source.includes('const THANKS_CREDITS = [') && thanksSource.includes('THANKS_CREDITS.map'), 'Thanks credits text should come from an editable list');
const thanksCreditsSource = source.slice(source.indexOf('const THANKS_CREDITS = ['), source.indexOf('function StarIcon'));
assert.ok(thanksCreditsSource.includes("kind: 'title', text: '致用户'") && thanksCreditsSource.includes('致每一位发现彩蛋的你')
  && thanksCreditsSource.includes('恭喜你发现了这个隐藏的彩蛋') && !thanksCreditsSource.includes('圣诞彩蛋')
  && thanksCreditsSource.includes('感谢你选择 OmicsDS') && !thanksCreditsSource.includes('一直使用')
  && thanksCreditsSource.includes('仍有不足') && thanksCreditsSource.includes('不断进步、持续更新') && thanksCreditsSource.includes('离不开你的支持')
  && thanksCreditsSource.includes('联系开发者') && thanksCreditsSource.includes('GitHub 上提交 Issue')
  && thanksCreditsSource.includes('点上一颗星') && thanksCreditsSource.includes('打赏开发者')
  && thanksCreditsSource.includes('下雪彩蛋开关') && thanksCreditsSource.includes('会有一场雪为你慢慢落下')
  && thanksCreditsSource.includes('渐渐堆积') && thanksCreditsSource.includes('关掉开关便会放晴')
  && thanksCreditsSource.includes('—— OmicsDS 开发者'), 'Thanks copy should cover the 致用户 message and sign as OmicsDS 开发者');
assert.ok(!source.includes('圣诞快乐') && !source.includes('Merry Christmas'), 'Thanks page should use 致用户 instead of Christmas greeting');
assert.match(source, /@keyframes od-thanks-roll \{ from \{ transform: translateY\(0\); \} to \{ transform: translateY\(-50%\); \} \}/, 'Credits should scroll seamlessly by exactly one duplicated segment');
assert.match(source, /\.od-thanks-viewport \{[^}]*mask-image: linear-gradient\(to bottom, transparent 0%, #000 13%, #000 86%, transparent 100%\)/, 'Credits viewport should fade text at top and bottom');
assert.ok(thanksSource.includes('去 GitHub 给我 Star') && thanksSource.includes('href: aboutUrls.repository') && thanksSource.includes("target: '_blank'") && thanksSource.includes("rel: 'noreferrer noopener'"), 'Thanks page should link the GitHub Star action to the repository');
assert.ok(thanksSource.includes('h(StarIcon)') && thanksSource.includes('h(GiftIcon)') && thanksSource.includes('od-thanks-btn-spark-a') && thanksSource.includes('od-thanks-btn-spark-b'), 'Thanks buttons should include festive icons and sparkles');
assert.ok(thanksSource.includes("className: 'od-thanks-btn od-thanks-btn-tip'") && thanksSource.includes("onClick: () => openAboutView('tip')") && thanksSource.includes("'打赏开发者'"), 'Thanks page should open the tip page from 打赏开发者');
assert.match(source, /\.od-thanks-btn-star \{[^}]*repeating-linear-gradient/, 'GitHub Star button should have a festive ribbon pattern');
assert.match(source, /\.od-thanks-btn-tip \{[^}]*repeating-linear-gradient/, 'Tip button should have a festive ribbon pattern');
assert.ok(source.includes('const backToThanks = React.useCallback') && source.includes("onClick: backToThanks }, '返回致谢'") && source.includes("aboutReturnFocusRef.current === 'thanks' ? 'tip'"), 'Tip page should return to thanks and focus should return to the Christmas button');
assert.ok(source.includes('.od-thanks-viewport { overflow-y: auto; -webkit-mask-image: none; mask-image: none; background: rgba(8, 15, 40, .45); }'), 'Reduced motion should make thanks credits statically scrollable');
assert.ok(source.includes('.od-thanks-snow { display: none; }') && source.includes('.od-thanks-santa-scene { left: 50%; margin-left: -190px; transform: none; }'), 'Reduced motion should hide falling snow and keep big Santa statically centered in the interface');
assert.ok(source.includes('.od-thanks-segment-dup { display: none; }'), 'Reduced motion should hide the duplicated credits segment');
const tipSource = source.slice(source.indexOf('const tipView ='), source.indexOf('const feedbackView ='));
assert.ok(tipSource.includes("'aria-label': '赞赏平台'") && tipSource.includes("tipPlatform === 'wechat'") && tipSource.includes("tipPlatform === 'alipay'"), 'Tip page should offer 支付宝 and 微信 platform switches');
assert.ok(tipSource.includes("className: 'od-mode-switch od-about-kinds od-tip-platforms'"), 'Tip platform switch should use its centered modifier');
assert.match(source, /\.od-tip-platforms \{[^}]*align-self: center;/, 'Tip platform switch should be centered');
assert.ok(tipSource.includes("}, '支付宝')") && tipSource.includes("}, '微信')")
  && tipSource.indexOf("}, '支付宝')") < tipSource.indexOf("}, '微信')"), 'Alipay tab should come before the WeChat tab');
const tipCaptionSource = source.slice(source.indexOf('const tipQrCaption ='), source.indexOf('const tipView ='));
assert.ok(!source.includes('请扫码后手动输入金额') && !source.includes('手动输入金额'), 'Tip page should not prompt for manual amount entry');
assert.ok(tipCaptionSource.includes("'赞赏支持 OmicsDS'") && !tipCaptionSource.includes('微信扫一扫'), 'WeChat caption should only show 赞赏支持 OmicsDS');
assert.ok(tipCaptionSource.includes('? `¥${tipAmount}`') && !tipCaptionSource.includes('支付宝扫一扫') && !tipCaptionSource.includes('支付宝通用收款码') && !tipCaptionSource.includes('请选择金额'), 'Alipay caption should only show the preset amount');
assert.ok(tipCaptionSource.includes(": '赞赏支持 OmicsDS'"), 'Alipay should fall back to 赞赏支持 OmicsDS when no preset amount is shown');
assert.ok(source.includes("const [tipPlatform, setTipPlatform] = React.useState('alipay')") && source.includes("setTipPlatform('alipay'); setTipAmount(null);"), 'Tip page should open on Alipay by default');
assert.ok(source.includes('const TIP_PRESET_AMOUNTS = [1, 5, 10, 20]')
  && source.includes("className: 'od-tip-amounts'")
  && source.includes("'aria-label': '赞赏金额'")
  && source.includes('onClick: () => setTipAmount(amount)')
  && source.includes("onClick: () => setTipAmount('other')")
  && source.includes("}, '其他金额')"), 'Alipay tab should offer the four preset amounts plus 其他金额');
assert.ok(!source.includes('TIP_RANDOM_AMOUNTS') && !source.includes('od-tip-custom') && !source.includes('od-tip-input')
  && !source.includes('od-tip-dice') && !source.includes('DieIcon') && !source.includes("placeholder: '自定义金额'")
  && !source.includes('tipRandomAmount') && !source.includes('tipAmountNumber'), 'Custom amount input and dice button should be removed');
const tipStageIndex = tipSource.indexOf("className: 'od-tip-stage'");
const tipAmountsIndex = tipSource.indexOf("className: 'od-tip-amounts'");
const tipQrIndex = tipSource.indexOf("className: 'od-tip-qrwrap'");
assert.ok(tipStageIndex >= 0 && tipAmountsIndex > tipStageIndex && tipAmountsIndex < tipQrIndex
  && tipSource.slice(tipStageIndex, tipAmountsIndex).includes("tipPlatform === 'alipay'"), 'Alipay amount buttons should sit left of the QR code in a shared stage');
assert.match(source, /\.od-tip-stage \{[^}]*display: flex;[^}]*justify-content: center/, 'Tip stage should center its contents in both tabs');
assert.match(source, /\.od-tip-stage \{[^}]*position: relative;[^}]*justify-content: center/, 'Tip stage should keep the QR code centered in both tabs');
assert.match(source, /\.od-tip-amounts \{[^}]*flex-direction: column;/, 'Alipay amount buttons should stack vertically');
assert.match(source, /\.od-tip-amounts \{[^}]*position: absolute;[^}]*right: calc\(50% \+ 98px\);/, 'Alipay amount buttons should sit left of the centered QR without shifting it');
assert.match(source, /\.od-tip-qrwrap \{[^}]*width: 228px;/, 'QR wrapper should keep a stable width across tabs');
assert.match(source, /\.od-tip-caption \{[^}]*white-space: nowrap;/, 'QR caption should stay on one line to avoid height jumps');
assert.match(source, /\.od-tip-caption \{[^}]*min-height: 19px;/, 'QR caption row should keep its height when empty');
assert.ok(source.includes('赞赏用于版本更新与新项目开发，以及购买番茄味乐事薯片。'), 'Tip page should show the requested statement');
assert.ok(!source.includes('不附带功能解锁或服务承诺') && !source.includes('插件不校验到账') && !source.includes('非购买商品或服务'), 'Tip page should not show the removed disclaimer');
assert.ok(source.includes("wechat: 'data:image/png;base64,")
  && source.includes("1: 'data:image/jpeg;base64,")
  && source.includes("5: 'data:image/jpeg;base64,")
  && source.includes("10: 'data:image/jpeg;base64,")
  && source.includes("20: 'data:image/jpeg;base64,")
  && source.includes("general: 'data:image/jpeg;base64,"), 'Tip page should embed all six local QR images');
assert.ok(source.includes('od-tip-qr-image') && source.includes('二维码待配置'), 'Tip page should render local QR images with a clear fallback');
assert.ok(source.includes("h(MailIcon), h('span', null, '联系开发者')"), 'Contact developer button should show the mail icon and its label');
assert.ok(source.includes('onClick: copyDeveloperEmail') && source.includes('copyTextToClipboard(feedbackEmail)'), 'Contact developer should copy the dedicated mailbox');
assert.ok(source.includes('开发者邮箱已复制'), 'Copying the developer mailbox should give a clear local confirmation');
assert.ok(!source.includes("'隐私说明'"), 'The old 隐私说明 label should not remain');
assert.ok(!/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.test(source), 'Feedback mailbox must not be stored as plaintext in the client bundle');

// First-run gate: CLI and Skill must be complete and inside the plugin's
// declared compatibility range before the panel opens.
const gateSource = source.slice(source.indexOf('function OnboardingGate('), source.indexOf('function VersionUpdatePanel('));
assert.ok(gateSource.includes("className: 'od-gate'") && gateSource.includes("className: 'od-btn od-btn-primary od-gate-install'")
  && gateSource.includes('od-gate-recheck') && gateSource.includes("'重新检查已安装状态'"),
  'First-run gate should present the install action and a recheck action');
assert.ok(!/稍后再说|暂不安装|od-closebtn|closeAbout|Escape/.test(gateSource)
  && !/['"`](跳过|稍后)/.test(gateSource)
  && (gateSource.match(/type: 'button'/g) || []).length === 2,
  'First-run gate must not offer a skip, later, or close escape and should only expose install and recheck actions');
assert.ok(gateSource.includes('安装会创建一个用户目录下的独立 Python 运行环境，并安装目标工具版本的 OmicsDS CLI')
  && gateSource.includes('同时把随插件打包的 Skill'),
  'First-run gate should explain the managed CLI environment and bundled Skill install');
assert.ok(source.includes("if (!gateReady) {") && source.includes('h(OnboardingGate, {')
  && source.includes('const gateReady = gateAllowsMain({')
  && source.includes('passedVersion: gatePassedVersion,'),
  'Panel must switch to the onboarding gate until CLI and Skill match the plugin');
{
  const gateReturn = source.slice(source.indexOf('if (!gateReady) {'), source.indexOf('const totalSize ='));
  assert.ok(!gateReturn.includes('aboutModal') && !gateReturn.includes('SnowLayer') && !gateReturn.includes('h(\'div\', { className: \'od-head\' }')
    && !gateReturn.includes('head,') && gateReturn.includes("className: 'od-gate-boot'"),
    'Gate must replace the main panel, About modal and snow layer entirely; an unknown first status shows only a neutral check state');
}
assert.ok(source.includes("api('/components/status')") && source.includes("api('/components/install', { method: 'POST' })")
  && source.includes("api('/updates/check')"), 'Client should query Host component status, install, and update routes');
assert.ok(source.includes('React.useEffect(() => { refreshComponentStatus(); }, [refreshComponentStatus]);')
  && source.includes("if (!componentJobRunning) return undefined;")
  && source.includes("if (!gateReady || updateCheck.status !== 'idle') return;"),
  'Client should check component status on mount, poll a running install job, and check updates once ready');
assert.ok(!source.includes('内容稍后补充'), 'Version button must no longer show the placeholder toast');
assert.ok(source.includes('onClick: openUpdateView') && source.includes("openAboutView('update')"),
  'Version button should open the version-and-update subpage');
{
  const openUpdateSource = source.slice(source.indexOf('const openUpdateView = React.useCallback'), source.indexOf('const openThanksEgg = React.useCallback'));
  assert.ok(openUpdateSource.includes('refreshComponentStatus();') && openUpdateSource.includes('refreshUpdateCheck();'),
    'Opening the version-and-update view should re-check component versions and available updates');
}
assert.ok(source.includes("'data-update': updateAvailable ? 'true' : undefined")
  && source.includes("className: 'od-about-update-dot'")
  && source.includes("className: 'od-about-version-arrow'") && source.includes('od-about-versionbtn-update')
  && source.includes('const compatibleUpdateAvailable = updateCheckReady && Boolean(updateCheck.data?.plugin_update_available);')
  && source.includes('const dshUpdateRequiredAvailable = updateCheckReady && Boolean(updateCheck.data?.plugin_update_requires_dsh);')
  && source.includes('const updateAvailable = compatibleUpdateAvailable || dshUpdateRequiredAvailable;')
  && source.includes("'有版本更新需先更新 DSH'")
  && source.includes("'发现新版本，需先更新 DSH'"),
  'About button and version button should show an update marker for compatible updates and for newer releases requiring a DSH update');
{
  const updatePanelSource = source.slice(source.indexOf('function VersionUpdatePanel('), source.indexOf('function Panel('));
  assert.ok(!updatePanelSource.includes('aboutBackRef') && !updatePanelSource.includes('backToAbout'),
    'VersionUpdatePanel must not reference Panel-scoped back navigation');
  assert.ok(source.includes("const updateView = h(React.Fragment, null,\n        h(BackButton, { buttonRef: aboutBackRef, onClick: backToAbout }, '返回关于'),\n        h(VersionUpdatePanel, { updateCheck, componentStatus, onRefresh: refreshUpdateCheck }),"),
    'Update view should render its own back button inside Panel scope');
}
assert.ok(source.includes("aboutView === 'update' ? '版本与更新'") && source.includes("aboutView === 'update' ? updateView"),
  'Version and update subpage should have a title and body');
assert.ok(source.includes('.od-gate-root { align-items: center; justify-content: center; overflow-y: auto;')
  && source.includes('.od-gate-card { display: flex; flex-direction: column;')
  && source.includes('.od-gate-install, .od-gate-recheck {')
  && source.includes('.od-update-panel {') && source.includes('.od-about-update-dot {'),
  'Gate and update views need dedicated responsive styles');

// Compatibility range model: CLI/Skill only need to satisfy the plugin's
// declared range, and a passed version surfaces later component problems as a
// repair banner/dialog instead of silently ignoring them.
{
  const gateFnSource = source.slice(source.indexOf('function OnboardingGate('), source.indexOf('function VersionUpdatePanel('));
  const versionFnSource = source.slice(source.indexOf('function VersionUpdatePanel('), source.indexOf('function ComponentRepairDialog('));
  const repairFnSource = source.slice(source.indexOf('function ComponentRepairDialog('), source.indexOf('function Panel('));
  assert.ok(source.includes('function componentCompatible(component)')
    && source.includes("if (typeof component.compatible === 'boolean') return component.compatible;")
    && gateFnSource.includes('const toolchainVersion = toolchain.version || pluginVersion;')
    && gateFnSource.includes('const cliCompatible = componentCompatible(cli);')
    && gateFnSource.includes('const skillCompatible = componentCompatible(skill);')
    && gateFnSource.includes('安装 CLI 与 Skill ${toolchainVersion}')
    && gateFnSource.includes('在兼容范围内')
    && !gateFnSource.includes('三者版本必须保持同步')
    && versionFnSource.includes('componentCompatible(cli)')
    && !versionFnSource.includes('使用同一版本号发布')
    && !versionFnSource.includes('CLI / Skill 兼容范围')
    && !versionFnSource.includes('目标工具版本 v${toolchainVersion}'),
    'Gate and version panel should evaluate CLI/Skill against the declared compatibility range and toolchain target');
  assert.ok(repairFnSource.includes("role: 'dialog'") && repairFnSource.includes('修复 OmicsDS 组件')
    && repairFnSource.includes('重新检查') && repairFnSource.includes('安装/修复 CLI 与 Skill ${targetVersion}')
    && repairFnSource.includes('自定义 CLI 版本不兼容') && repairFnSource.includes('请先安装 Python 3.10+')
    && repairFnSource.includes("'aria-busy': running ? 'true' : undefined")
    && !repairFnSource.includes('setRepairOpen') && !repairFnSource.includes('refreshComponentStatus')
    && !repairFnSource.includes('repairDialogRef'),
    'Repair dialog should be a module-level component showing status, progress, errors and scoped repair actions');
  assert.ok(source.includes('const [repairOpen, setRepairOpen] = React.useState(false);')
    && source.includes('const repairDialogRef = React.useRef(null);')
    && source.includes('useDialogFocus(Boolean(repairOpen), repairDialogRef);')
    && source.includes('const gatePassedForVersion = Boolean(currentPluginVersion && gatePassedVersion === currentPluginVersion);')
    && source.includes("const showRepairNotice = gatePassedForVersion && componentStatus.status === 'ready' && !componentsAligned;")
    && source.includes("className: 'od-notice od-notice-warn od-repair-banner'")
    && source.includes("'OmicsDS 组件需要修复'")
    && source.includes('onClick: openRepairDialog')
    && source.includes("'修复组件'"),
    'A passed plugin version should keep the main panel and show a repair banner when tools become missing or incompatible');
  const mainReturn = source.slice(source.lastIndexOf("return h('div', { className: 'od-root' },"));
  assert.ok(mainReturn.includes('head,\n        dshCompatBanner,\n        repairNotice,') && mainReturn.includes('repairModal,')
    && source.includes("setToast('OmicsDS 组件已恢复兼容')")
    && source.includes("if (e.key === 'Escape' && !componentJobRunning) setRepairOpen(false);"),
    'Main panel should render the DSH compatibility banner, repair notice/dialog; a successful repair should close the dialog with confirmation');
  const gateEarlyReturn = source.slice(source.indexOf('if (!gateReady) {'), source.indexOf('const totalSize ='));
  assert.ok(!gateEarlyReturn.includes('repairNotice') && !gateEarlyReturn.includes('repairModal'),
    'The repair banner/dialog belong to the main panel, not the welcome gate');
  assert.ok(source.includes('const timer = setInterval(check, 30000);')
    && source.includes("document.addEventListener('visibilitychange', onVisibility)")
    && source.includes("document.removeEventListener('visibilitychange', onVisibility)")
    && source.includes('if (!gateReady || !gatePassedForVersion || componentJobRunning) return undefined;'),
    'A passed version should re-check components in the background every 30s and when the page becomes visible');
  assert.ok(source.includes('.od-repair-banner {') && source.includes('.od-repair-modal {')
    && source.includes('.od-repair-open {') && source.includes('.od-repair-actions {'),
    'Repair banner and dialog need dedicated responsive styles');
}

// Panel switching should not flash the gate or discard the view position/state.
assert.ok(source.includes('let savedMainScroll = null;')
  && source.includes('let componentStatusMemory = null;')
  && source.includes('let componentJobMemory = null;')
  && source.includes('let updateCheckMemory = null;')
  && source.includes("let gatePassedVersionMemory = '';"),
  'Verified component, install-job and update state must survive DSH slot unmounts');
assert.ok(source.includes("const [componentStatus, setComponentStatus] = React.useState(() => componentStatusMemory || { status: 'loading', data: null, error: '' });")
  && source.includes("const [componentJob, setComponentJob] = React.useState(() => componentJobMemory || null);")
  && source.includes("const [updateCheck, setUpdateCheck] = React.useState(() => updateCheckMemory || { status: 'idle', data: null, error: '' });"),
  'Panel remount should initialize gate and update state from the module cache instead of showing a loading gate');
assert.ok(source.includes("if (componentStatus.status === 'ready' && componentStatus.data) componentStatusMemory = componentStatus;")
  && source.includes('if (componentJob) componentJobMemory = componentJob;')
  && source.includes("if (updateCheck.status === 'ready' || updateCheck.status === 'error') updateCheckMemory = updateCheck;"),
  'Successful status, active install job and update checks should refresh the module cache');
assert.ok(source.includes("const GATE_PASSED_VERSION_KEY = 'omicsds.gatePassedVersion';")
  && source.includes('function readGatePassedVersion()') && source.includes('function writeGatePassedVersion(version)')
  && source.includes('function gateAllowsMain({ pluginVersion, passedVersion, aligned })')
  && source.includes('return Boolean(pluginVersion && passedVersion && passedVersion === pluginVersion);'),
  'Gate pass must be remembered per plugin version with a single completeness/alignment decision point');
assert.ok(source.includes("const [gatePassedVersion, setGatePassedVersion] = React.useState(() => {")
  && source.includes('if (!gatePassedVersionMemory) gatePassedVersionMemory = readGatePassedVersion();')
  && source.includes("const recordGatePassed = React.useCallback((version) => {")
  && source.includes('gatePassedVersionMemory = version;')
  && source.includes('writeGatePassedVersion(version);')
  && (source.match(/recordGatePassed\(data\.plugin_version\)/g) || []).length >= 2
  && source.includes('if (componentStatus.status === \'ready\' && componentStatus.data?.ready) {\n          recordGatePassed(componentStatus.data.plugin_version);'),
  'A confirmed pass must be written to local storage and module memory when status reports complete, aligned tools');
assert.ok(source.includes('React.useLayoutEffect(() => {\n        if (!gateReady || selectedKey || !restoreListScrollRef.current) return undefined;\n        const apply = () => {\n          if (mainRef.current) {\n            mainRef.current.scrollTop = listScrollRef.current;\n            restoreListScrollRef.current = false;\n          }\n        };')
  && source.includes('}, [selectedKey, gateReady]);'),
  'List scroll restoration should wait until the gate has resolved and the main scroll container exists');
assert.ok(source.includes("savedMainScroll = { viewKey, top };")
  && source.includes("const viewKey = editOpen && selectedKey ? `edit:${selectedKey}` : selectedKey ? `view:${selectedKey}` : 'list';")
  && source.includes('mainRef.current.scrollTop = saved.top;')
  && source.includes('}, [gateReady, viewKey]);'),
  'Detail and edit scroll positions should survive panel remounts without reintroducing gate flicker');
assert.ok(source.includes("const [detailSection, setDetailSection] = React.useState(() => savedView?.detailSection || 'overview');")
  && source.includes("section = 'overview', onSectionChange = null,")
  && source.includes('section: detailSection, onSectionChange: setDetailSection,')
  && source.includes('libraryScope, query, filters, category, sort, selectedKey, detailSection, editOpen, editForm, editNewType,')
  && source.includes("setDetailSection('overview');"),
  'The active dataset detail tab should persist across panel switches and reset when navigating to another view');

// Client behavior smoke: download actions expose per-job in-flight feedback.
let factory = null;
globalThis.window = { __ModuleLoader__: { load(definition) { factory = definition.factory; } } };
globalThis.__OMICSDS_CLIENT_TEST__ = true;
try {
  vm.runInThisContext(source, { filename: 'packages/dsh-plugin/client.js' });
  const plugin = factory((name) => {
    if (name === 'react') return { createElement: (...args) => args, Fragment: 'Fragment' };
    throw new Error(`unexpected require: ${name}`);
  });
  const {
    downloadJobActions, aboutVersionLabel, aboutGithubUrls, aboutFeedbackEmail,
    feedbackIssueUrl, feedbackEmailUrl, tipQrSelection, OnboardingGate, InstallSuccess, OnboardingGuide, ReadyNextStep, MigrationPromptCard, DismissibleNotice,
    GuideArtIngest, GuideArtWork, GuideArtManage, LibraryTabs, VersionUpdatePanel, gateAllowsMain,
    ComponentRepairDialog, componentCompatible,
    dshCompatibilityLabel, dshCompatNotice, dshCompatPairKey, readDshCompatDismissed, writeDshCompatDismissed,
    readPageNoticesDismissed, writePageNoticesDismissed, pageNoticeKey, snowToggleReminder,
    formatAmount, formatBytes, formatSize, withoutLibrary,
    readGatePassedVersion, writeGatePassedVersion,
    migrationPrompt, shouldShowOnboardingGuide, shouldHoldForOnboardingCatalog, newLibraryFromCatalog,
    readOnboardingGuideDone, writeOnboardingGuideDone, readOnboardingPendingLibrary, writeOnboardingPendingLibrary,
  } = plugin.__test;
  const propsOf = (result) => result[1] || {};
  const textOf = (node) => {
    if (typeof node === 'string') return node;
    if (Array.isArray(node)) return node.slice(2).map((child) => textOf(child)).join('');
    return '';
  };

  assert.equal(snowToggleReminder(true), '已开启下雪彩蛋：建议切换到深色背景，雪花会更明显',
    'turning on the snow easter egg should remind the user to switch to a dark background');
  assert.equal(snowToggleReminder(false), '', 'turning the snow easter egg off should stay silent');

  assert.equal(gateAllowsMain({ pluginVersion: '1.0.0', passedVersion: '', aligned: false }), false,
    'an unconfirmed version with incomplete tools must keep the onboarding gate');
  assert.equal(gateAllowsMain({ pluginVersion: '1.0.0', passedVersion: '', aligned: true }), true,
    'complete and aligned tools satisfy the single gate check');
  assert.equal(gateAllowsMain({ pluginVersion: '1.0.0', passedVersion: '1.0.0', aligned: false }), true,
    'once confirmed for a plugin version, the gate must not reappear later in that version cycle');
  assert.equal(gateAllowsMain({ pluginVersion: '1.1.0', passedVersion: '1.0.0', aligned: false }), false,
    'a new plugin version requires one fresh gate check');
  assert.equal(gateAllowsMain({ pluginVersion: '', passedVersion: '1.0.0', aligned: false }), false,
    'without a known current version a previous pass must not be trusted');
  assert.equal(gateAllowsMain({ pluginVersion: '1.1.0', passedVersion: '1.0.0', aligned: true }), true,
    'a new plugin version passes automatically when tools are already complete and aligned');
  {
    const store = new Map();
    globalThis.window.localStorage = {
      getItem(key) { return store.has(key) ? store.get(key) : null; },
      setItem(key, value) { store.set(key, String(value)); },
      removeItem(key) { store.delete(key); },
    };
    assert.equal(readGatePassedVersion(), '', 'no gate pass is recorded before the first confirmation');
    writeGatePassedVersion('1.0.0');
    assert.equal(store.get('omicsds.gatePassedVersion'), '1.0.0', 'a gate pass must persist under the version-cycle key');
    assert.equal(readGatePassedVersion(), '1.0.0');
    writeGatePassedVersion('1.1.0');
    assert.equal(readGatePassedVersion(), '1.1.0', 'a newer plugin version replaces the stored gate pass');
    delete globalThis.window.localStorage;
    assert.equal(readGatePassedVersion(), '', 'unavailable local storage degrades to no persisted pass without throwing');
    writeGatePassedVersion('1.2.0');
  }

  assert.equal(aboutVersionLabel({ status: 'loading', data: null }), 'Version …');
  assert.equal(aboutVersionLabel({ status: 'error', data: null }), 'Version —');
  assert.equal(
    aboutVersionLabel({ status: 'ready', data: { plugin_version: '1.0.0' } }),
    'Version 1.0.0',
  );
  assert.equal(aboutVersionLabel({ status: 'ready', data: {} }), 'Version —');
  const wechatQr = tipQrSelection('wechat', 5);
  assert.equal(wechatQr.key, 'wechat');
  assert.ok(wechatQr.src.startsWith('data:image/png;base64,') && wechatQr.src.length > 1000, 'WeChat QR image should be embedded locally');
  for (const amount of [1, 5, 10, 20]) {
    const fixedQr = tipQrSelection('alipay', amount);
    assert.equal(fixedQr.key, String(amount));
    assert.ok(fixedQr.src.startsWith('data:image/jpeg;base64,') && fixedQr.src.length > 1000, `Alipay ¥${amount} fixed QR image should be embedded locally`);
  }
  assert.equal(tipQrSelection('alipay', '5').key, '5');
  assert.equal(tipQrSelection('alipay', null).key, 'general');
  assert.equal(tipQrSelection('alipay', undefined).key, 'general');
  assert.equal(tipQrSelection('alipay', 'other').key, 'general');
  assert.equal(tipQrSelection('alipay', 2).key, 'general');
  assert.equal(tipQrSelection('alipay', 0).key, 'general');
  assert.ok(tipQrSelection('alipay', null).src.startsWith('data:image/jpeg;base64,') && tipQrSelection('alipay', null).src.length > 1000, 'Alipay general QR image should be embedded locally');
  assert.ok(tipQrSelection('alipay', 'other').src.startsWith('data:image/jpeg;base64,') && tipQrSelection('alipay', 'other').src.length > 1000, '其他金额 button should use the embedded Alipay general QR image');
  assert.deepEqual(aboutGithubUrls({ status: 'idle', data: null }), {
    repository: 'https://github.com/misteel/OmicsDS',
    issues: 'https://github.com/misteel/OmicsDS/issues',
  });
  assert.deepEqual(aboutGithubUrls({
    status: 'ready',
    data: {
      repository_url: 'https://github.com/example/omics-tool',
      issues_url: 'https://github.com/example/omics-tool/issues',
    },
  }), {
    repository: 'https://github.com/example/omics-tool',
    issues: 'https://github.com/example/omics-tool/issues',
  });
  const feedbackForm = {
    kind: 'idea', title: '希望支持导出', details: '希望可以导出当前筛选结果。',
  };
  const issue = new URL(feedbackIssueUrl('https://github.com/misteel/OmicsDS/issues', feedbackForm));
  assert.equal(issue.pathname, '/misteel/OmicsDS/issues/new');
  assert.equal(issue.searchParams.get('title'), '[反馈] 希望支持导出');
  const issueBody = issue.searchParams.get('body');
  assert.ok(issueBody.includes('**类型**：功能建议'));
  assert.ok(issueBody.includes('希望可以导出当前筛选结果。'));
  assert.ok(!issueBody.includes('**联系方式**'));
  assert.ok(!issueBody.includes('由 OmicsDS 关于页预填'));
  assert.ok(!issueBody.includes('---'));
  assert.ok(feedbackIssueUrl('javascript:alert(1)', feedbackForm).startsWith('https://github.com/misteel/OmicsDS/issues/new?'));
  const feedbackEmail = aboutFeedbackEmail();
  assert.match(feedbackEmail, /^[^@\s]+@[^@\s]+\.[^@\s]+$/);
  const emailUrl = new URL(feedbackEmailUrl(feedbackEmail, feedbackForm));
  assert.equal(emailUrl.protocol, 'mailto:');
  assert.equal(emailUrl.pathname, feedbackEmail);
  assert.equal(emailUrl.searchParams.get('subject'), '[反馈] 希望支持导出');
  const emailBody = emailUrl.searchParams.get('body');
  assert.ok(emailBody.includes('**类型**：功能建议'));
  assert.ok(emailBody.includes('希望可以导出当前筛选结果。'));
  assert.ok(!emailBody.includes('**联系方式**'));
  assert.ok(!emailBody.includes('由 OmicsDS 关于页预填'));
  assert.ok(!emailBody.includes('---'));
  assert.equal(feedbackEmailUrl('not-an-email', feedbackForm), '');
  assert.ok(source.includes("api('/open-mailto'") && source.includes('body: JSON.stringify({ url: emailUrl })'), 'Email action should use the Host native mailto opener');

  const collectNodes = (node, out = []) => {
    if (Array.isArray(node)) {
      if (node[1] && typeof node[1] === 'object' && !Array.isArray(node[1]) && typeof node[1].className === 'string') out.push(node);
      for (const child of node) {
        if (Array.isArray(child)) collectNodes(child, out);
      }
    }
    return out;
  };
  const collectComponents = (node, out = []) => {
    if (Array.isArray(node)) {
      if (typeof node[0] === 'function') out.push(node);
      for (const child of node) {
        if (Array.isArray(child)) collectComponents(child, out);
      }
    }
    return out;
  };
  const allText = (node) => {
    if (typeof node === 'string') return node;
    if (Array.isArray(node)) return node.slice(2).map((child) => allText(child)).join('');
    return '';
  };
  const collectStatusRows = (node, out = []) => {
    if (Array.isArray(node)) {
      if (typeof node[0] === 'function' && node[0].name === 'GateStatusRow') out.push(node[1] || {});
      for (const child of node) {
        if (Array.isArray(child)) collectStatusRows(child, out);
      }
    }
    return out;
  };
  const gateData = {
    plugin_version: '1.0.0', dsh_version: '0.4.0-rc.1', platform: 'win32',
    toolchain: { version: '1.0.0', compatible: '^1.0.0' },
    python: { found: true, supported: true, version: '3.12.14' },
    cli: { found: false, path: '', mode: 'missing', version: '', compatible: false, matches: false, auto_update_skipped: false, hint: '' },
    skill: { found: false, path: '', version: '', compatible: false, matches: false },
    bundled_skill: { found: true, path: '', version: '1.0.0', matches_target: true }, ready: false,
  };
  const loadingGate = OnboardingGate({ status: { status: 'loading', data: null, error: '' }, job: null, onInstall() {}, onRetry() {} });
  const loadingInstall = collectNodes(loadingGate).find((node) => node[1].className.includes('od-gate-install'));
  assert.ok(loadingInstall && loadingInstall[1].disabled === true && allText(loadingGate).includes('正在检查本机组件状态'),
    'Gate should show a checking state with installation disabled while Host status loads');
  const readyGate = OnboardingGate({ status: { status: 'ready', data: gateData, error: '' }, job: null, onInstall() {}, onRetry() {} });
  const installButton = collectNodes(readyGate).find((node) => node[1].className.includes('od-gate-install'));
  assert.ok(installButton && installButton[1].disabled === false && allText(readyGate).includes('安装 CLI 与 Skill 1.0.0'),
    'Gate should install CLI and Skill with the plugin version when components are missing');
  assert.ok(!/跳过|稍后再说|暂不安装/.test(allText(readyGate)), 'Gate should not offer a skip path');
  const runningGate = OnboardingGate({
    status: { status: 'ready', data: gateData, error: '' },
    job: { status: 'running', message: '正在创建隔离的 CLI 运行环境…' },
    onInstall() {}, onRetry() {},
  });
  const runningButton = collectNodes(runningGate).find((node) => node[1].className.includes('od-gate-install'));
  assert.ok(runningButton[1].disabled === true && runningButton[1]['aria-busy'] === 'true'
    && allText(runningGate).includes('正在安装…') && allText(runningGate).includes('正在创建隔离的 CLI 运行环境…'),
    'Gate should show install progress and lock the action while the Host job runs');
  const failedGate = OnboardingGate({
    status: { status: 'ready', data: gateData, error: '' },
    job: { status: 'failed', message: '安装失败', error: '未检测到 Python 3.10+' },
    onInstall() {}, onRetry() {},
  });
  const failedButton = collectNodes(failedGate).find((node) => node[1].className.includes('od-gate-install'));
  assert.ok(failedButton[1].disabled === false && allText(failedGate).includes('重试安装') && allText(failedGate).includes('未检测到 Python 3.10+'),
    'Gate should expose a retry after a failed install and show the Host error');
  const customBlockedGate = OnboardingGate({
    status: {
      status: 'ready', error: '',
      data: {
        ...gateData,
        cli: { found: true, path: 'custom-cli', mode: 'custom', version: '0.9.0', matches: false, auto_update_skipped: true, hint: '自定义 CLI 路径' },
        skill: { found: true, version: '1.0.0', matches: true },
      },
    },
    job: null, onInstall() {}, onRetry() {},
  });
  const customBlockedButton = collectNodes(customBlockedGate).find((node) => node[1].className.includes('od-gate-install'));
  assert.ok(customBlockedButton[1].disabled === true && allText(customBlockedGate).includes('自定义 CLI 版本不兼容'),
    'Gate should not pretend a mismatched custom CLI can be auto-replaced');
  const pythonMissingGate = OnboardingGate({
    status: { status: 'ready', error: '', data: { ...gateData, python: { found: false, supported: false, version: '', error: '未检测到 Python 3.10+' } } },
    job: null, onInstall() {}, onRetry() {},
  });
  const pythonMissingButton = collectNodes(pythonMissingGate).find((node) => node[1].className.includes('od-gate-install'));
  assert.ok(pythonMissingButton[1].disabled === true && allText(pythonMissingGate).includes('请先安装 Python 3.10+'),
    'Gate should block CLI installation until Python 3.10+ is available and say why');
  const skillOnlyGate = OnboardingGate({
    status: {
      status: 'ready', error: '',
      data: {
        ...gateData,
        python: { found: false, supported: false, version: '' },
        cli: { found: true, path: 'dev-cli', mode: 'editable', version: '1.0.0', matches: true, auto_update_skipped: true },
        skill: { found: false, path: '', version: '', matches: false },
      },
    },
    job: null, onInstall() {}, onRetry() {},
  });
  const skillOnlyButton = collectNodes(skillOnlyGate).find((node) => node[1].className.includes('od-gate-install'));
  assert.ok(skillOnlyButton[1].disabled === false && allText(skillOnlyGate).includes('安装 Skill 1.0.0'),
    'Gate should only install the missing Skill when a matching editable CLI is already available');

  const DSH_REASSURANCE = '插件只是数据库的可视化外壳，不影响 CLI、Skill 和本地数据库的运行。';
  const testedDshCompat = {
    current: '0.4.0-rc.1', engines: '>=0.3.0-rc.3 <1.0.0-0 || ^0.4.0-alpha.2 || ^0.4.1-alpha.1',
    tested: ['0.3.0-rc.5', '0.4.0-rc.1', '0.4.1-alpha.1'], min_tested: '0.3.0-rc.5', max_tested: '0.4.1-alpha.1',
    in_range: true, status: 'tested',
  };
  const newerDshCompat = {
    ...testedDshCompat, current: '0.4.1', status: 'untested-newer',
  };
  {
    const testedGate = OnboardingGate({
      status: { status: 'ready', data: { ...gateData, dsh_compat: testedDshCompat }, error: '' },
      job: null, onInstall() {}, onRetry() {},
    });
    const testedRows = collectStatusRows(testedGate);
    const testedDshRow = testedRows.find((row) => row.label === 'DSH 版本');
    assert.ok(testedDshRow.detail === '0.4.0-rc.1 · 已测试' && testedDshRow.ok === true
      && !collectNodes(testedGate).some((node) => node[1].className.includes('od-gate-dshnote')),
      'Gate should show a tested DSH version as compatible without a warning');

    const newerGate = OnboardingGate({
      status: { status: 'ready', data: { ...gateData, dsh_version: '0.4.1', dsh_compat: newerDshCompat }, error: '' },
      job: null, onInstall() {}, onRetry() {},
    });
    const newerGateText = allText(newerGate);
    const newerGateRow = collectStatusRows(newerGate).find((row) => row.label === 'DSH 版本');
    const newerGateInstall = collectNodes(newerGate).find((node) => node[1].className.includes('od-gate-install'));
    assert.ok(newerGateRow.detail === '0.4.1 · 高于已测试版本'
      && newerGateText.includes('当前 DSH 版本高于插件已测试范围')
      && newerGateText.includes('高于本插件已测试的最高版本 0.4.1-alpha.1')
      && newerGateText.includes('不保证全部功能正常')
      && newerGateText.includes(DSH_REASSURANCE)
      && newerGateInstall[1].disabled === false,
      'Welcome gate should warn non-blockingly when DSH is newer than tested versions');
    assert.ok((source.slice(source.indexOf('function OnboardingGate('), source.indexOf('function VersionUpdatePanel(')).match(/type: 'button'/g) || []).length === 2,
      'The DSH compatibility warning on the welcome gate must not add an escape/skip action');

    const olderGate = OnboardingGate({
      status: {
        status: 'ready', error: '',
        data: {
          ...gateData, dsh_version: '0.3.0-rc.3',
          dsh_compat: { ...testedDshCompat, current: '0.3.0-rc.3', status: 'untested-older' },
        },
      },
      job: null, onInstall() {}, onRetry() {},
    });
    assert.ok(allText(olderGate).includes('当前 DSH 版本低于插件已测试范围')
      && allText(olderGate).includes('低于本插件已测试的最低版本 0.3.0-rc.5')
      && allText(olderGate).includes('建议方便时更新 DSH')
      && allText(olderGate).includes(DSH_REASSURANCE),
    'Welcome gate should suggest updating DSH when current DSH is older than tested versions');

    const incompatibleGate = OnboardingGate({
      status: {
        status: 'ready', error: '',
        data: {
          ...gateData, dsh_version: '1.0.0',
          dsh_compat: { ...testedDshCompat, current: '1.0.0', in_range: false, status: 'incompatible' },
        },
      },
      job: null, onInstall() {}, onRetry() {},
    });
    const incompatibleRow = collectStatusRows(incompatibleGate).find((row) => row.label === 'DSH 版本');
    assert.ok(incompatibleRow.detail === '1.0.0 · 不在兼容范围' && incompatibleRow.ok === false
      && allText(incompatibleGate).includes('当前 DSH 与插件兼容范围不匹配')
      && allText(incompatibleGate).includes('DSH 通常会在加载前阻止该组合')
      && allText(incompatibleGate).includes(DSH_REASSURANCE),
    'If DSH loads an out-of-range plugin through an exemption, the gate should still explain the risk');

    assert.equal(dshCompatibilityLabel(testedDshCompat), '已测试');
    assert.equal(dshCompatibilityLabel(newerDshCompat), '高于已测试版本');
    assert.equal(dshCompatibilityLabel({ ...testedDshCompat, status: 'untested-older' }), '低于已测试版本');
    assert.equal(dshCompatibilityLabel({ ...testedDshCompat, status: 'untested-between' }), '尚未测试');
    assert.equal(dshCompatibilityLabel({ ...testedDshCompat, current: '1.0.0', status: 'incompatible' }), '不在兼容范围');
    assert.equal(dshCompatNotice(testedDshCompat), null, 'Tested DSH versions need no soft warning');
    for (const status of ['untested-newer', 'untested-older', 'untested-between', 'untested', 'incompatible', 'unknown']) {
      const notice = dshCompatNotice({ ...testedDshCompat, status });
      assert.ok(notice && notice.title && notice.detail.includes(DSH_REASSURANCE),
        `DSH compatibility status ${status} should produce a notice with the reassurance sentence`);
    }
  }

  assert.equal(componentCompatible({ found: false, compatible: true }), false, 'missing components are never compatible');
  assert.equal(componentCompatible({ found: true, compatible: true }), true);
  assert.equal(componentCompatible({ found: true, compatible: false, matches: true }), false,
    'the compatibility flag should win over the legacy matches alias');
  assert.equal(componentCompatible({ found: true, matches: true }), true,
    'older status payloads without compatible fall back to matches');
  assert.equal(componentCompatible({ found: true }), false);

  const updatedGateData = {
    ...gateData,
    plugin_version: '1.1.0',
    toolchain: { version: '1.0.0', compatible: '^1.0.0' },
    cli: { found: true, path: 'dev-cli', mode: 'editable', version: '1.0.0', compatible: true, matches: true, auto_update_skipped: true },
    skill: { found: true, path: 'skill', version: '0.9.0', compatible: false, matches: false },
    ready: false,
  };
  const updatedGate = OnboardingGate({ status: { status: 'ready', data: updatedGateData, error: '' }, job: null, onInstall() {}, onRetry() {} });
  {
    const updatedGateText = allText(updatedGate);
    const updatedButton = collectNodes(updatedGate).find((node) => node[1].className.includes('od-gate-install'));
    const updatedRows = collectStatusRows(updatedGate);
    const updatedCliRow = updatedRows.find((row) => row.label === 'OmicsDS CLI');
    const updatedSkillRow = updatedRows.find((row) => row.label === 'OmicsDS Skill');
    assert.ok(updatedButton[1].disabled === false && updatedGateText.includes('安装 Skill 1.0.0')
      && !updatedGateText.includes('安装 Skill 1.1.0')
      && updatedGateText.includes('安装 OmicsDS 运行组件 1.0.0')
      && updatedCliRow.ok === true && updatedCliRow.detail.includes('v1.0.0 · 在兼容范围内')
      && updatedSkillRow.ok === false && updatedSkillRow.detail.includes('v0.9.0 · 不兼容（需要 ^1.0.0）'),
      'Gate should target the toolchain version and only reinstall the out-of-range component while keeping a compatible CLI');
  }
  const compatibleRangeData = {
    ...updatedGateData,
    cli: { found: true, mode: 'managed', version: '1.0.4', compatible: true, matches: true },
    skill: { found: true, version: '1.0.5', compatible: true, matches: true },
    ready: true,
  };
  const compatiblePanel = VersionUpdatePanel({
    componentStatus: { status: 'ready', data: compatibleRangeData },
    updateCheck: { status: 'ready', data: { plugin_version: '1.1.0', dsh_version: '0.4.0-rc.1', plugin_update_available: false, latest: { version: '1.1.0' } } },
    onRefresh() {},
  });
  assert.ok(allText(compatiblePanel).includes('v1.0.4 · 在兼容范围内')
    && allText(compatiblePanel).includes('v1.0.5 · 在兼容范围内')
    && allText(compatiblePanel).includes('CLI 与 Skill 均在兼容范围内且已完整安装'),
    'Version panel should accept compatible CLI/Skill versions that differ from the plugin and toolchain target');
  const incompatiblePanel = VersionUpdatePanel({
    componentStatus: { status: 'ready', data: { ...updatedGateData } },
    updateCheck: { status: 'ready', data: { plugin_version: '1.1.0', dsh_version: '0.4.0-rc.1', plugin_update_available: false } },
    onRefresh() {},
  });
  assert.ok(allText(incompatiblePanel).includes('v0.9.0 · 不兼容（需要 ^1.0.0）')
    && allText(incompatiblePanel).includes('CLI 或 Skill 缺失或不在兼容范围内'),
    'Version panel should spell out the required compatibility range for an incompatible component');

  const repairDialog = ComponentRepairDialog({
    status: { status: 'ready', data: updatedGateData, error: '' }, job: null, dialogRef: { current: null },
    onInstall() {}, onRetry() {}, onClose() {},
  });
  {
    const repairText = allText(repairDialog);
    const repairButton = collectNodes(repairDialog).find((node) => node[1].className.includes('od-repair-install'));
    const repairRows = collectStatusRows(repairDialog);
    const repairCliRow = repairRows.find((row) => row.label === 'OmicsDS CLI');
    const repairSkillRow = repairRows.find((row) => row.label === 'OmicsDS Skill');
    assert.ok(repairText.includes('修复 OmicsDS 组件')
      && repairText.includes('当前插件 v1.1.0 声明的 CLI 与 Skill 兼容范围为 ^1.0.0，目标工具版本为 v1.0.0')
      && repairText.includes('重新检查') && repairText.includes('关闭')
      && repairCliRow.ok === true && repairCliRow.detail.includes('v1.0.0 · 在兼容范围内')
      && repairSkillRow.ok === false && repairSkillRow.detail.includes('v0.9.0 · 不兼容（需要 ^1.0.0）')
      && repairButton[1].disabled === false
      && textOf(repairButton) === '安装/修复 Skill 1.0.0',
      'Repair dialog should explain the compatibility range and only repair the missing/out-of-range Skill');
  }
  const repairRunning = ComponentRepairDialog({
    status: { status: 'ready', data: updatedGateData, error: '' },
    job: { status: 'running', message: '正在安装 Skill 1.0.0…' }, dialogRef: { current: null },
    onInstall() {}, onRetry() {}, onClose() {},
  });
  {
    const runningRepairButton = collectNodes(repairRunning).find((node) => node[1].className.includes('od-repair-install'));
    const closeButton = collectNodes(repairRunning).find((node) => node[1].className.includes('od-repair-close'));
    assert.ok(runningRepairButton[1].disabled === true && runningRepairButton[1]['aria-busy'] === 'true'
      && textOf(runningRepairButton) === '正在修复…'
      && closeButton[1].disabled === true
      && allText(repairRunning).includes('正在安装 Skill 1.0.0…'),
      'Repair dialog should lock its actions and show progress while the Host job runs');
  }
  const repairFailed = ComponentRepairDialog({
    status: { status: 'ready', data: updatedGateData, error: '' },
    job: { status: 'failed', message: '安装失败', error: '备份旧 Skill 失败：EPERM' }, dialogRef: { current: null },
    onInstall() {}, onRetry() {}, onClose() {},
  });
  {
    const failedRepairButton = collectNodes(repairFailed).find((node) => node[1].className.includes('od-repair-install'));
    assert.ok(failedRepairButton[1].disabled === false && textOf(failedRepairButton) === '重试修复'
      && allText(repairFailed).includes('备份旧 Skill 失败：EPERM'),
      'Repair dialog should show the Host error and offer a retry');
  }
  const repairCustomBlocked = ComponentRepairDialog({
    status: {
      status: 'ready', error: '',
      data: {
        ...updatedGateData,
        cli: { found: true, mode: 'custom', version: '0.9.0', compatible: false, matches: false, hint: '自定义 CLI 路径版本不在插件兼容范围内' },
      },
    },
    job: null, dialogRef: { current: null }, onInstall() {}, onRetry() {}, onClose() {},
  });
  {
    const customRepairButton = collectNodes(repairCustomBlocked).find((node) => node[1].className.includes('od-repair-install'));
    assert.ok(customRepairButton[1].disabled === true && textOf(customRepairButton) === '自定义 CLI 版本不兼容'
      && allText(repairCustomBlocked).includes('自定义 CLI 路径版本不在插件兼容范围内'),
      'Repair dialog must not auto-replace an incompatible custom CLI');
  }
  const repairPythonMissing = ComponentRepairDialog({
    status: {
      status: 'ready', error: '',
      data: {
        ...updatedGateData,
        python: { found: false, supported: false, version: '' },
        cli: { found: false, mode: 'missing', compatible: false, matches: false },
        skill: { found: false, compatible: false, matches: false },
      },
    },
    job: null, dialogRef: { current: null }, onInstall() {}, onRetry() {}, onClose() {},
  });
  {
    const pythonRepairButton = collectNodes(repairPythonMissing).find((node) => node[1].className.includes('od-repair-install'));
    assert.ok(pythonRepairButton[1].disabled === true && textOf(pythonRepairButton) === '请先安装 Python 3.10+'
      && allText(repairPythonMissing).includes('安装/修复 CLI 与 Skill 1.0.0') === false,
      'Repair dialog should block CLI installation until Python 3.10+ is available');
  }
  const repairReady = ComponentRepairDialog({
    status: { status: 'ready', data: compatibleRangeData, error: '' }, job: null, dialogRef: { current: null },
    onInstall() {}, onRetry() {}, onClose() {},
  });
  {
    const readyRepairButton = collectNodes(repairReady).find((node) => node[1].className.includes('od-repair-install'));
    assert.ok(readyRepairButton[1].disabled === true && textOf(readyRepairButton) === '组件均已兼容',
      'Repair dialog should have nothing to install when both components are compatible');
  }

  const syncedStatus = { status: 'ready', data: { ...gateData, ready: true, cli: { found: true, mode: 'managed', version: '1.0.0', compatible: true, matches: true }, skill: { found: true, version: '1.0.0', compatible: true, matches: true } } };
  const updatePanel = VersionUpdatePanel({
    componentStatus: syncedStatus,
    updateCheck: { status: 'ready', data: { plugin_version: '1.0.0', dsh_version: '0.4.0-rc.1', plugin_update_available: true, latest: { version: '1.2.0' } } },
    onRefresh() {},
  });
  {
    const panelText = allText(updatePanel);
    assert.ok(panelText.includes('v1.0.0 → 可更新至 v1.2.0')
      && panelText.includes('发现兼容当前 DSH 0.4.0-rc.1 的新版本 v1.2.0')
      && panelText.includes('Plugins → Installed') && panelText.includes('重新检查更新'),
      'Update panel should list versions and direct plugin updates through DSH Plugins or Discover');
  }
  const latestPanel = VersionUpdatePanel({
    componentStatus: syncedStatus,
    updateCheck: { status: 'ready', data: { plugin_version: '1.0.0', dsh_version: '0.4.0-rc.1', plugin_update_available: false, latest: { version: '1.0.0' } } },
    onRefresh() {},
  });
  assert.ok(allText(latestPanel).includes('已是最新兼容版本') && allText(latestPanel).includes('CLI 与 Skill 均在兼容范围内且已完整安装'),
    'Update panel should confirm synced components and the latest compatible release');
  {
    const latestText = allText(latestPanel);
    const cards = collectNodes(latestPanel).filter((node) => propsOf(node).className === 'od-update-card');
    assert.equal(cards.length, 4, 'Update panel should show exactly DSH, plugin, CLI and Skill cards');
    assert.ok(textOf(cards[0]).includes('当前 DSH') && textOf(cards[1]).includes('OmicsDS 插件')
      && textOf(cards[2]).includes('OmicsDS CLI') && textOf(cards[3]).includes('OmicsDS Skill')
      && latestText.includes('在兼容范围内')
      && !latestText.includes('CLI / Skill 兼容范围')
      && !latestText.includes('目标工具版本'),
      'Update panel should put current DSH first and omit the compatibility-range row');
  }
  const unsyncedPanel = VersionUpdatePanel({
    componentStatus: { status: 'ready', data: gateData },
    updateCheck: { status: 'ready', data: { plugin_version: '1.0.0', dsh_version: '0.4.0-rc.1', plugin_update_available: false } },
    onRefresh() {},
  });
  assert.ok(allText(unsyncedPanel).includes('但 CLI 或 Skill 缺失或不在兼容范围内'),
    'Update panel should not claim CLI and Skill are synced when they are missing');
  const errorPanel = VersionUpdatePanel({
    componentStatus: syncedStatus,
    updateCheck: { status: 'error', error: '检查更新超时', data: null },
    onRefresh() {},
  });
  assert.ok(allText(errorPanel).includes('检查更新失败：检查更新超时'),
    'Update panel should surface update-check failures with a retry action');

  // DSH compatibility and update classification on the About → Version page.
  {
    const statusWithCompat = (compat, extra = {}) => ({
      status: 'ready',
      data: { ...syncedStatus.data, dsh_version: compat.current, dsh_compat: compat, ...extra },
    });
    const bothPanel = VersionUpdatePanel({
      componentStatus: statusWithCompat(testedDshCompat),
      updateCheck: {
        status: 'ready',
        data: {
          plugin_version: '1.0.0', dsh_version: '0.4.0-rc.1',
          plugin_update_available: true, latest: { version: '1.2.0' },
          plugin_update_requires_dsh: true,
          latest_published: { version: '2.0.0', engines: { dsh: '^0.5.0' } },
        },
      },
      onRefresh() {},
    });
    const bothText = allText(bothPanel);
    assert.ok(bothText.includes('0.4.0-rc.1 · 已测试')
      && bothText.includes('v1.0.0 → 可更新至 v1.2.0')
      && bothText.includes('另外发现更新的插件版本 v2.0.0')
      && bothText.includes('需要 DSH ^0.5.0')
      && bothText.includes('请先更新 DSH')
      && !bothText.includes('当前 DSH 版本高于插件已测试范围'),
    'Version panel should offer the compatible update and separately guide updating DSH for an even newer release');

    const dshOnlyPanel = VersionUpdatePanel({
      componentStatus: statusWithCompat(testedDshCompat),
      updateCheck: {
        status: 'ready',
        data: {
          plugin_version: '1.0.0', dsh_version: '0.4.0-rc.1',
          plugin_update_available: false, latest: { version: '1.0.0' },
          plugin_update_requires_dsh: true,
          latest_published: { version: '2.0.0', engines: { dsh: '^0.5.0' } },
        },
      },
      onRefresh() {},
    });
    const dshOnlyText = allText(dshOnlyPanel);
    assert.ok(dshOnlyText.includes('v1.0.0 → 最新 v2.0.0（需更新 DSH）')
      && dshOnlyText.includes('发现更新的插件版本 v2.0.0')
      && dshOnlyText.includes('请先更新 DSH')
      && !dshOnlyText.includes('发现兼容当前 DSH')
      && !dshOnlyText.includes('已是最新兼容版本'),
    'When only a DSH-incompatible update exists, the version page should guide the user to update DSH first');

    const untestedNewerPanel = VersionUpdatePanel({
      componentStatus: statusWithCompat(newerDshCompat),
      updateCheck: {
        status: 'ready',
        data: {
          plugin_version: '1.0.0', dsh_version: '0.4.1',
          plugin_update_available: false, plugin_update_requires_dsh: false,
          latest: { version: '1.0.0' }, latest_published: { version: '1.0.0' },
        },
      },
      onRefresh() {},
    });
    const untestedNewerText = allText(untestedNewerPanel);
    assert.ok(untestedNewerText.includes('0.4.1 · 高于已测试版本')
      && untestedNewerText.includes('当前 DSH 版本高于插件已测试范围')
      && untestedNewerText.includes('不保证全部功能正常')
      && untestedNewerText.includes(DSH_REASSURANCE),
    'Version page should show the non-blocking DSH compatibility notice for untested newer hosts');
    assert.equal(collectNodes(untestedNewerPanel).filter((node) => propsOf(node).className === 'od-update-card').length, 4,
      'DSH compatibility guidance must not add or remove the four component cards');

    const incompatiblePanel = VersionUpdatePanel({
      componentStatus: statusWithCompat({
        ...testedDshCompat, current: '1.0.0', in_range: false, status: 'incompatible',
      }),
      updateCheck: {
        status: 'ready',
        data: {
          plugin_version: '1.0.0', dsh_version: '1.0.0',
          plugin_update_available: false, plugin_update_requires_dsh: false,
          latest: { version: '1.0.0' }, latest_published: { version: '1.0.0' },
        },
      },
      onRefresh() {},
    });
    assert.ok(allText(incompatiblePanel).includes('1.0.0 · 不在兼容范围')
      && allText(incompatiblePanel).includes('当前 DSH 与插件兼容范围不匹配')
      && allText(incompatiblePanel).includes(DSH_REASSURANCE),
    'Version page should explain an out-of-range DSH loaded through an explicit exemption');
  }

  // Main-panel DSH compatibility banner is dismissible per (plugin, DSH) pair.
  {
    assert.ok(source.includes("const DSH_COMPAT_DISMISSED_KEY = 'omicsds.dshCompatDismissed';")
      && source.includes('function dshCompatPairKey(')
      && source.includes('const dshCompatKey = dshCompatPairKey(currentPluginVersion, currentDshVersion);')
      && source.includes('const showDshCompatBanner = Boolean(dshCompatInfo && dshCompatKey && dshCompatDismissed !== dshCompatKey);')
      && source.includes('writeDshCompatDismissed(dshCompatKey)')
      && source.includes('const dismissDshCompatBanner = React.useCallback')
      && source.includes("className: `od-notice od-dshcompat-banner od-dshcompat-${dshCompatInfo.tone}`")
      && source.includes("'aria-label': '关闭 DSH 兼容性提示'")
      && source.includes('dshCompatBanner,')
      && source.includes('head, dshCompatBanner, repairNotice,')
      && source.includes('.od-dshcompat-banner {')
      && source.includes('.od-dshcompat-dismiss {'),
    'The main panel should show a dismissible DSH compatibility banner and keep it in the loading state too');
    assert.equal(dshCompatPairKey('1.0.0', '0.4.0-rc.1'), '1.0.0|0.4.0-rc.1');
    assert.notEqual(dshCompatPairKey('1.0.0', '0.4.1'), dshCompatPairKey('1.0.0', '0.4.0-rc.1'),
      'A DSH version change should surface the banner again');
    assert.notEqual(dshCompatPairKey('1.1.0', '0.4.0-rc.1'), dshCompatPairKey('1.0.0', '0.4.0-rc.1'),
      'A plugin version change should surface the banner again');
    assert.equal(dshCompatPairKey('', '0.4.1'), '');
    const store = new Map();
    globalThis.window.localStorage = {
      getItem(key) { return store.has(key) ? store.get(key) : null; },
      setItem(key, value) { store.set(key, String(value)); },
      removeItem(key) { store.delete(key); },
    };
    assert.equal(readDshCompatDismissed(), '', 'No DSH compatibility notice is dismissed before the user closes one');
    const firstKey = dshCompatPairKey('1.0.0', '0.4.1');
    writeDshCompatDismissed(firstKey);
    assert.equal(store.get('omicsds.dshCompatDismissed'), firstKey);
    assert.equal(readDshCompatDismissed(), firstKey);
    delete globalThis.window.localStorage;
    writeDshCompatDismissed(dshCompatPairKey('1.1.0', '0.4.1'));
    assert.equal(readDshCompatDismissed(), '1.1.0|0.4.1',
      'Dismissal should still work in session memory when local storage is unavailable');
  }

  // Persistent page reminders (duplicates, offline libraries, refresh failures, catalog warnings) are closable.
  {
    assert.ok(source.includes("const PAGE_NOTICE_DISMISSED_KEY = 'omicsds.dismissedPageNotices';")
      && source.includes('function readPageNoticesDismissed()')
      && source.includes('function writePageNoticesDismissed(')
      && source.includes('function pageNoticeKey(kind, details)')
      && source.includes('const [dismissedPageNotices, setDismissedPageNotices] = React.useState(() => readPageNoticesDismissed());')
      && source.includes('const dismissPageNotice = React.useCallback((key) => {')
      && source.includes('writePageNoticesDismissed(next);')
      && source.includes('const duplicateNoticeKey = pageNoticeKey(')
      && source.includes('const offlineNoticeKey = pageNoticeKey(')
      && source.includes('const refreshErrorNoticeKey = state.error && datasets.length ? pageNoticeKey(')
      && source.includes('const catalogWarningNotices = (cat.warnings || [])')
      && source.includes('function DismissibleNotice({ text, onDismiss })')
      && source.includes('const dismissibleNotice = (key, text) => {')
      && source.includes("className: 'od-notice od-notice-warn od-page-notice', role: 'status'")
      && source.includes("className: 'od-notice-dismiss'")
      && source.includes("'aria-label': '关闭提醒', title: '关闭提醒'")
      && source.includes('dupCount ? dismissibleNotice(duplicateNoticeKey, `发现 ${dupCount} 组跨库重复数据集；不会自动合并或删除。`) : null')
      && source.includes('offline.length ? dismissibleNotice(offlineNoticeKey, `离线库：')
      && source.includes('dismissibleNotice(refreshErrorNoticeKey, `刷新目录失败：')
      && source.includes('catalogWarningNotices.map((warning) => dismissibleNotice(warning.key, warning.text))')
      && source.includes('.od-page-notice {')
      && source.includes('.od-notice-dismiss {')
      && source.includes('.od-notice-dismiss:focus-visible {'),
    'Persistent page reminders should render a closable button and remember dismissals by notice signature');
    assert.equal(pageNoticeKey('offline', ['LIB-B', 'LIB-A']), 'offline:LIB-A|LIB-B',
      'Notice signatures should not depend on library ordering');
    assert.notEqual(pageNoticeKey('duplicates', ['group-a']), pageNoticeKey('duplicates', ['group-a', 'group-b']),
      'A changed duplicate set should surface the reminder again');
    const store = new Map();
    globalThis.window.localStorage = {
      getItem(key) { return store.has(key) ? store.get(key) : null; },
      setItem(key, value) { store.set(key, String(value)); },
      removeItem(key) { store.delete(key); },
    };
    assert.deepEqual(readPageNoticesDismissed(), [], 'No page reminder is dismissed before the user closes one');
    const duplicateKey = pageNoticeKey('duplicates', ['group-a']);
    writePageNoticesDismissed([duplicateKey]);
    assert.deepEqual(JSON.parse(store.get('omicsds.dismissedPageNotices')), [duplicateKey]);
    assert.deepEqual(readPageNoticesDismissed(), [duplicateKey]);
    writePageNoticesDismissed(Array.from({ length: 40 }, (_, i) => `warning:${i}`));
    assert.equal(readPageNoticesDismissed().length, 32, 'Dismissed notice keys should be capped');
    assert.equal(readPageNoticesDismissed()[0], 'warning:8');
    delete globalThis.window.localStorage;
    assert.equal(readPageNoticesDismissed().length, 32, 'Dismissals should remain in session memory without local storage');
    const calls = [];
    const notice = DismissibleNotice({
      text: '发现 1 组跨库重复数据集；不会自动合并或删除。',
      onDismiss: () => calls.push('dismiss'),
    });
    assert.equal(propsOf(notice).className, 'od-notice od-notice-warn od-page-notice');
    assert.equal(propsOf(notice).role, 'status');
    assert.ok(allText(notice).includes('发现 1 组跨库重复数据集'));
    const dismissButton = collectNodes(notice).find((node) => propsOf(node).className === 'od-notice-dismiss');
    assert.ok(dismissButton && dismissButton[0] === 'button' && propsOf(dismissButton).type === 'button'
      && propsOf(dismissButton)['aria-label'] === '关闭提醒'
      && propsOf(dismissButton).title === '关闭提醒'
      && typeof propsOf(dismissButton).onClick === 'function',
    'the reminder should render a keyboard-accessible close button with a clear label');
    propsOf(dismissButton).onClick();
    assert.deepEqual(calls, ['dismiss'], 'clicking close should invoke the dismissal callback');
  }

  // Install success transition, library management and canonical size units.
  {
    const successView = InstallSuccess({ status: syncedStatus, onEnter() {} });
    const enterButton = collectNodes(successView).find((node) => typeof propsOf(node).className === 'string' && propsOf(node).className.includes('od-success-enter'));
    assert.ok(allText(successView).includes('安装完成') && allText(successView).includes('准备就绪')
      && allText(successView).includes('进入 OmicsDS') && allText(successView).includes('CLI v1.0.0')
      && allText(successView).includes('Skill v1.0.0') && enterButton && typeof enterButton[1].onClick === 'function',
      'Install completion should render a success transition with version chips and an explicit enter action');
  }
  assert.ok(source.includes('function InstallSuccess(') && source.includes('h(InstallSuccess, {')
    && source.includes('installSuccessMemory') && source.includes('const startGateInstall = React.useCallback')
    && source.includes("setComponentJob({ status: 'queued', message: '正在准备安装…' })")
    && source.includes('onInstall: startGateInstall')
    && source.includes('if (installSuccess && gatePassedForVersion) {'),
    'Onboarding install should hold the main panel behind the success transition until the user clicks enter');
  {
    const tabs = LibraryTabs({
      libraries: [{ id: 'LIB-A', name: 'Alpha', online: true, path: 'X:\\Alpha' }],
      datasets: [], scope: 'all', onChange() {}, renameId: '', renameName: '', renameBusy: false,
      onRenameStart() {}, onRenameChange() {}, onRenameSubmit() {}, onRenameCancel() {}, onManageLibraries() {},
    });
    const manageButton = collectNodes(tabs).find((node) => propsOf(node).className === 'od-libmanage');
    assert.ok(manageButton && textOf(manageButton) === '库管理' && allText(tabs).includes('所有库'),
      'Library tabs should include a right-side Library management button');
  }
  assert.ok(/\.od-libbar \{[^}]*display: flex;/.test(source)
    && /\.od-libmanage \{[^}]*border: 0;/.test(source)
    && source.includes("className: 'od-btn od-btn-danger od-libmanage-remove'")
    && source.includes('删除库只会移除该库在插件中的注册，不会删除库目录、库内数据或索引文件')
    && source.includes('此操作只删除插件中的库注册，不删除完整库')
    && source.includes("api('/library/unregister'"),
    'Library management should be borderless, list registered libraries, and warn that deletion only removes the plugin registration');
  {
    const purgeSource = source.slice(source.indexOf('const purgeLibraryCompletely = async'), source.indexOf('const chooseFolder = async'));
    assert.ok(purgeSource.includes("api('/library/delete'")
      && purgeSource.includes('confirm_name: expectedName')
      && purgeSource.includes("String(confirmName || '').trim() !== expectedName")
      && purgeSource.includes('库名称确认不一致，未执行完全删除')
      && purgeSource.includes('withoutLibrary(catalogMemory || state.catalog, libraryId)')
      && purgeSource.includes('已完全删除库：${target.name || target.id}（库目录与全部数据已永久删除）')
      && purgeSource.includes('无法完全删除库：${err?.message || String(err)}'),
    'Complete library deletion should require the exact confirmed name and only remove the local catalog entry after the Host API succeeds');
    assert.ok(source.includes("role: 'radiogroup'") && source.includes("'aria-label': '删除方式'")
      && source.includes('仅删除注册（保留数据）') && source.includes('完全删除库')
      && source.includes('不会进入回收站，无法恢复') && source.includes('永久删除整个库目录与全部数据')
      && source.includes('id: \'od-delete-confirm-name\'') && source.includes('od-delete-confirm-input')
      && source.includes('const purgeReady = !isPurge || typedConfirm.trim() === confirmTarget;')
      && source.includes('disabled: actionBusy || !purgeReady')
      && source.includes('必须完整输入库名称后，「永久删除库」按钮才会启用。')
      && source.includes('purgeLibraryCompletely(confirmLib.id, confirmTarget)'),
    'Library deletion should offer explicit registration-only and complete-delete modes, with typed-name confirmation required for the irreversible option');
    assert.ok(source.includes("className: 'od-delete-modes'")
      && source.includes("className: `od-delete-mode od-delete-mode-danger${deleteMode === 'purge' ? ' od-delete-mode-on' : ''}`")
      && source.includes('.od-delete-mode-danger.od-delete-mode-on {')
      && source.includes(".od-delete-mode:focus-visible {")
      && source.includes('.od-delete-confirm-input { width: 100%; }'),
    'The delete-mode selector should have visible selected states, keyboard focus, and a full-width confirmation input');
  }
  {
    const removed = withoutLibrary({
      libraries: [{ id: 'LIB-A' }, { id: 'LIB-B' }],
      datasets: [{ dataset_id: 'DS-A', library_id: 'LIB-A' }, { dataset_id: 'DS-B', library_id: 'LIB-B' }],
      assets: [{ asset_id: 'AS-A', library_id: 'LIB-A' }],
      recycle_bin: [{ trash_id: 'T-A', library_id: 'LIB-A' }],
      duplicates: [
        { dataset_ids: ['A', 'B'], libraries: [{ id: 'LIB-A' }, { id: 'LIB-B' }] },
        { dataset_ids: ['B', 'C'], libraries: [{ id: 'LIB-B' }, { id: 'LIB-C' }] },
      ],
    }, 'LIB-A');
    assert.deepEqual(removed.libraries.map((lib) => lib.id), ['LIB-B']);
    assert.deepEqual(removed.datasets.map((ds) => ds.dataset_id), ['DS-B']);
    assert.equal(removed.assets.length, 0);
    assert.equal(removed.recycle_bin.length, 0);
    assert.deepEqual(removed.duplicates.map((group) => group.dataset_ids), [['B', 'C']]);
  }
  assert.equal(formatAmount(0), '0 KB');
  assert.equal(formatAmount(4.9 * 1024), '4.9 KB');
  assert.equal(formatAmount(133 * 1024), '133 KB');
  assert.equal(formatAmount(0.011 * 1024 ** 3), '11.3 MB');
  assert.equal(formatAmount(12.8 * 1024 ** 3), '12.8 GB');
  assert.equal(formatAmount(1024 ** 2), '1 MB');
  assert.equal(formatAmount(1024 ** 3), '1 GB');
  assert.equal(formatAmount(1024 ** 4), '1 TB');
  assert.equal(formatSize(0.011), '11.3 MB');
  assert.equal(formatBytes(0), '');
  assert.ok(!source.includes(' GiB') && !source.includes(' KiB') && !source.includes(' MiB'),
    'User-facing size labels should use KB/MB/GB/TB rather than GiB/KiB/MiB');
  {
    const optimisticText = source.slice(source.indexOf('const optimisticAfterDelete = '), source.indexOf('const confirmDelete = '));
    assert.ok(optimisticText.includes('deletion_pending: true')
      && source.includes('const downloadState = online && late && canDownload && !deletionPending')
      && source.includes('c.deletion_pending !== true')
      && source.includes("label: '正在删除本地内容…'"),
      'While a content deletion is running, the component should show a deleting state and expose no download or retry action');
  }

  const paused = {
    id: 'job-1', status: 'paused', progress: {},
  };
  const idle = downloadJobActions(paused, {}, { canResume: true });
  assert.equal(idle.length, 1);
  assert.equal(textOf(idle[0][2]), '继续下载');
  assert.equal(propsOf(idle[0]).disabled, false);

  const busy = downloadJobActions(paused, {}, { canResume: true, action: { jobId: 'job-1', kind: 'retry' } });
  assert.equal(textOf(busy[0][2]), '继续中…');
  assert.equal(propsOf(busy[0]).disabled, true);
  assert.equal(propsOf(busy[0])['aria-busy'], 'true');

  const otherJobBusy = downloadJobActions(paused, {}, { canResume: true, action: { jobId: 'job-2', kind: 'pause' } });
  assert.equal(textOf(otherJobBusy[0][2]), '继续下载');
  assert.equal(propsOf(otherJobBusy[0]).disabled, true, 'all panel actions wait while another action is in flight');
  assert.equal(propsOf(otherJobBusy[0])['aria-busy'], undefined);

  const running = { id: 'job-3', status: 'running', progress: {} };
  const runningActions = downloadJobActions(running, {}, {
    action: { jobId: 'job-3', kind: 'cancel' },
  });
  assert.deepEqual(runningActions.map((item) => textOf(item[2])), ['暂停', '取消中…']);
  assert.ok(runningActions.every((item) => propsOf(item).disabled === true));
  assert.equal(propsOf(runningActions[1])['aria-busy'], 'true');

  const failed = downloadJobActions({ id: 'job-4', status: 'failed', progress: {}, error: 'x' }, {}, {
    canResume: false, action: null,
  });
  assert.equal(textOf(failed[0][2]), '重试下载');
  assert.equal(propsOf(failed[0]).disabled, true, 'offline retry stays disabled');

  // Newcomer loop: illustrated guide, state-driven visibility, prompt hand-off and completion notice.
  {
    const store = new Map();
    globalThis.window.localStorage = {
      getItem(key) { return store.has(key) ? store.get(key) : null; },
      setItem(key, value) { store.set(key, String(value)); },
      removeItem(key) { store.delete(key); },
    };
    assert.equal(readOnboardingGuideDone(), false, 'a fresh install starts with the newcomer guide not yet done');
    assert.equal(readOnboardingPendingLibrary(), '', 'no guided library is pending before one is added');
    writeOnboardingGuideDone(true);
    writeOnboardingPendingLibrary('LIB-1');
    assert.equal(store.get('omicsds.onboardingGuideDone'), '1');
    assert.equal(store.get('omicsds.onboardingPendingLibraryId'), 'LIB-1');
    assert.equal(readOnboardingGuideDone(), true);
    assert.equal(readOnboardingPendingLibrary(), 'LIB-1');
    writeOnboardingGuideDone(false);
    writeOnboardingPendingLibrary('');
    assert.equal(store.has('omicsds.onboardingGuideDone'), false);
    assert.equal(store.has('omicsds.onboardingPendingLibraryId'), false);
    delete globalThis.window.localStorage;
    assert.equal(readOnboardingGuideDone(), false, 'guide state degrades safely without local storage');
    writeOnboardingGuideDone(true);
    assert.equal(readOnboardingPendingLibrary(), '');
  }
  assert.equal(
    shouldShowOnboardingGuide({ gateReady: true, guideDone: false, catalogResolved: true, libraryCount: 0 }),
    true,
    'a new user with no libraries should see the illustrated guide after the component gate',
  );
  assert.equal(
    shouldShowOnboardingGuide({ gateReady: true, guideDone: false, catalogResolved: true, libraryCount: 1 }),
    false,
    'a user who already registered a library must go straight to the main panel',
  );
  assert.equal(
    shouldShowOnboardingGuide({ gateReady: true, guideDone: true, catalogResolved: true, libraryCount: 0 }),
    false,
    'once done or skipped the automatic guide must not return',
  );
  assert.equal(
    shouldShowOnboardingGuide({ gateReady: true, guideDone: true, forced: true, libraryCount: 2 }),
    true,
    'the guide can be reopened manually from the tutorial even when libraries already exist',
  );
  assert.equal(
    shouldShowOnboardingGuide({ gateReady: true, guideDone: false, catalogResolved: false, libraryCount: 0 }),
    false,
    'the guide waits for the catalog before choosing between new and existing users',
  );
  assert.equal(
    shouldShowOnboardingGuide({ gateReady: false, guideDone: false, forced: true, libraryCount: 0 }),
    false,
    'the component gate always comes before the guide',
  );
  assert.equal(
    shouldShowOnboardingGuide({ gateReady: true, guideDone: false, catalogResolved: true, libraryCount: 0, hasError: true }),
    false,
    'a catalog error should not trap the user in the guide',
  );
  assert.equal(
    shouldHoldForOnboardingCatalog({ gateReady: true, guideDone: false, catalogResolved: false }),
    true,
    'newcomers should not see the final welcome before the catalog decides whether the guide applies',
  );
  assert.equal(
    shouldHoldForOnboardingCatalog({ gateReady: true, guideDone: false, forced: true, catalogResolved: false }),
    false,
    'a forced guide does not wait for the catalog',
  );
  assert.equal(
    shouldHoldForOnboardingCatalog({ gateReady: true, guideDone: true, catalogResolved: false }),
    false,
    'returning users are not delayed by the guide decision',
  );
  {
    const libs = [
      { id: 'A', name: 'Alpha', path: 'G:\\Alpha' },
      { id: 'B', name: 'New Lib', path: 'G:\\New' },
    ];
    assert.equal(newLibraryFromCatalog(libs, { path: 'g:\\new', name: 'ignored', knownIds: new Set(['A']) }).id, 'B',
      'the added library should be matched by path even when its name was edited during creation');
    assert.equal(newLibraryFromCatalog(libs, { path: '', name: 'New Lib', knownIds: new Set(['A']) }).id, 'B',
      'the added library should fall back to its display name');
    assert.equal(newLibraryFromCatalog(libs, { path: 'G:\\unknown', name: 'Unknown', knownIds: new Set(['A']) }).id, 'B',
      'the only newly appeared library should still be recognised');
    assert.equal(newLibraryFromCatalog(libs, { path: 'G:\\unknown', name: 'Unknown', knownIds: new Set(['A', 'B']) }), null,
      'a library that was already known must not be treated as newly added');
  }
  const prompt = migrationPrompt({ name: 'My Library', path: 'G:\\Omics\\My Lib' });
  assert.equal(prompt, '/omicsds 我需要你帮我整理并迁移录入一些组学数据集',
    'the hand-off prompt should stay short and generic instead of embedding library identity or workflow instructions');
  assert.equal(migrationPrompt({ name: '', path: '' }), prompt,
    'the prompt should not depend on library metadata');
  {
    const guideSteps = [0, 1, 2].map((step) => OnboardingGuide({
      step, hasLibraries: false, onStep() {}, onCreate() {}, onRegister() {}, onDismiss() {},
    }));
    const guideTexts = guideSteps.map((view) => allText(view));
    assert.ok(guideTexts[0].includes('初次使用') && guideTexts[0].includes('建库，再把数据迁进来'),
      'guide step 1 should cover first use, library creation and migration');
    assert.ok(guideTexts[1].includes('对话中工作') && guideTexts[1].includes('查询、核对与整理'),
      'guide step 2 should cover working in the conversation');
    assert.ok(guideTexts[2].includes('可视化管理') && guideTexts[2].includes('回到 DSH 插件'),
      'guide step 3 should cover visual management back in the plugin');
    assert.ok(guideTexts[0].includes('新建我的第一个库') && guideTexts[0].includes('登记已有库')
      && guideTexts[0].includes('暂时跳过'),
    'the newcomer guide should offer the plugin-first create/register actions and a skip option');
    assert.ok(guideTexts[0].includes('请你确认目标库'),
      'the guide should say that an existing library is suggested first and only used after the user confirms it');
    assert.ok(guideTexts[0].includes('进阶') && guideTexts[0].includes('确认路径和名称'),
      'creating a library directly in chat should be presented as an advanced path that still confirms path and name');
    const artComponents = guideSteps.map((view) => collectComponents(view).find((node) => /^GuideArt/.test(node[0].name)));
    assert.deepEqual(artComponents.map((node) => node[0].name), ['GuideArtIngest', 'GuideArtWork', 'GuideArtManage'],
      'each guide step should render its own dedicated illustration component');
    for (const [index, Art] of [GuideArtIngest, GuideArtWork, GuideArtManage].entries()) {
      const svg = Art();
      assert.equal(propsOf(svg).className, 'od-guide-art');
      assert.equal(propsOf(svg).viewBox, '0 0 360 220');
      assert.ok(typeof propsOf(svg)['aria-label'] === 'string' && propsOf(svg)['aria-label'].length > 8,
        'each guide illustration needs a descriptive accessible label');
      const shapes = collectNodes(svg).filter((node) => ['rect', 'circle', 'ellipse', 'path', 'text'].includes(node[0]));
      assert.ok(shapes.length >= 15, `guide illustration ${index + 1} should be a real drawing (found ${shapes.length} shapes)`);
    }
    const advancedGuide = OnboardingGuide({
      step: 2, hasLibraries: true, onStep() {}, onCreate() {}, onRegister() {}, onDismiss() {},
    });
    assert.ok(allText(advancedGuide).includes('新建一个库') && allText(advancedGuide).includes('返回')
      && !allText(advancedGuide).includes('暂时跳过'),
    'a reopened guide with existing libraries should offer return instead of newcomer skip wording');
    assert.ok(collectNodes(advancedGuide).some((node) => propsOf(node).className === 'od-guide-tab od-guide-tab-on'
      && propsOf(node)['data-guide-step'] === 'manage'),
    'the active guide step should be marked in the step rail');
  }
  {
    const lib = { id: 'LIB-A', name: 'My Library', path: 'G:\\Omics\\My Library', online: true };
    const next = ReadyNextStep({ mode: 'create', library: lib, onEnter() {} });
    const nextText = allText(next);
    assert.ok(nextText.includes('准备就绪') && nextText.includes('库已建好') && nextText.includes('My Library')
      && nextText.includes('G:\\Omics\\My Library') && nextText.includes('进入 OmicsDS'),
    'creating a first library should lead to a ready-to-continue hand-off that names the target library');
    assert.ok(nextText.includes('新开一个对话') && nextText.includes('经你确认后再迁移')
      && nextText.includes('请你确认目标库') && nextText.includes('自动显示'),
    'the hand-off should explain the conversation step, explicit confirmation and automatic plugin refresh');
    assert.ok(collectNodes(next).some((node) => propsOf(node).className === 'od-btn od-btn-primary od-ready-enter'
      && typeof propsOf(node).onClick === 'function'),
    'the hand-off should keep an explicit enter action for visual management');
    const registered = ReadyNextStep({ mode: 'register', library: lib, onEnter() {} });
    assert.ok(allText(registered).includes('库已登记') && !allText(registered).includes('库已建好'),
      'registering an existing library should use its own ready wording');
    const card = MigrationPromptCard({ library: lib });
    const cardText = allText(card);
    assert.ok(cardText.includes('去对话里迁移或录入数据') && cardText.includes('/omicsds 我需要你帮我整理并迁移录入一些组学数据集')
      && cardText.includes('Agent 会先请你确认目标库，再问你旧数据的位置')
      && !cardText.includes('「My Library」') && !cardText.includes('请我确认要用它'),
    'the prompt card should expose the short generic prompt as selectable text and explain that the Agent will ask for the target library and old data location');
    assert.ok(collectNodes(card).some((node) => typeof node[0] === 'function'
      && node[0].name === 'CopyPromptButton'
      && propsOf(node).className === 'od-promptcard-copy'),
    'the prompt card should include the copy action next to the prompt');
  }
  {
    const copySource = source.slice(source.indexOf('function CopyPromptButton('), source.indexOf('function MigrationPromptCard('));
    assert.ok(copySource.includes('copyTextToClipboard(prompt)')
      && copySource.includes("state === 'ok' ? '已复制'")
      && copySource.includes("'aria-live': 'polite'")
      && copySource.includes("setTimeout(() => setState('idle'), 2200)"),
    'copying the prompt should use the clipboard helper and report success or failure accessibly');
    assert.ok(source.includes('function GuideArtIngest(') && source.includes('function GuideArtWork(')
      && source.includes('function GuideArtManage(') && source.includes("viewBox: '0 0 360 220'"),
    'the three guide illustrations should remain inline SVG artwork');
    assert.ok(source.includes('h(OnboardingGuide, {') && source.includes('h(ReadyNextStep, {')
      && source.includes("h(MigrationPromptCard, { library: guideLibrary, className: 'od-empty-prompt' })"),
    'the guide, ready hand-off and empty-library prompt should all be wired into the client');
    const guideReturn = source.indexOf('if (onboardingGuideVisible) {');
    const nextStepReturn = source.indexOf('if (onboardingNextStep) {');
    const welcomeReturn = source.indexOf('if (installSuccess && gatePassedForVersion) {');
    assert.ok(guideReturn > 0 && guideReturn < nextStepReturn && nextStepReturn < welcomeReturn,
      'the gate should be followed by the guide, then the library hand-off, then the final welcome');
    assert.ok(source.includes('onboardingCatalogPending') && source.includes('正在准备新手引导…')
      && source.includes('onboardingGuideVisible') && source.includes('onboardingNextStep'),
    'guide and hand-off visibility should be state-driven before the main panel');
    assert.ok(source.includes('pendingLibraryAddRef.current = pendingAdd;')
      && source.includes('const found = newLibraryFromCatalog(libraries, pending);')
      && source.includes('setOnboardingNextStep({ mode: pending.mode, library: found });')
      && source.includes('writeOnboardingPendingLibrary(found.id);')
      && source.includes('已检测到「${target.name || target.id}」录入了 ${count} 个数据集，可以开始可视化管理了'),
    'adding a library should advance the guide from the real catalog and close the loop once datasets arrive');
    assert.ok(source.includes('if (!gateReady || !catalogResolved || state.error || guideForced || guideDone) return;')
      && source.includes('onClick: openGuide') && source.includes('重新查看新手引导')
      && source.includes('查看新手引导'),
    'existing-library users should skip the automatic guide and be able to reopen it from the tutorial or empty state');
    assert.ok(source.includes('在对话里让 Agent 迁移或录入后，回到插件会自动显示。')
      && source.includes('完成后回到插件会自动显示') && !source.includes('刷新即可看到'),
    'empty-library and tutorial copy should describe automatic refresh instead of asking for a manual refresh');
    assert.ok(source.includes('function MigrationPromptCard(') && source.includes('function ReadyNextStep(')
      && source.includes("id: 'od-guide-title'") && source.includes("id: 'od-ready-title'"),
    'guide and ready pages should have accessible labelled headings');
    assert.ok(source.includes('.od-guide-art .ia-brand { fill: var(--dsw-alias-brand-primary); }')
      && source.includes('.od-guide-art .ia-success-soft {')
      && source.includes("grid-template-columns: repeat(3, minmax(0, 1fr))")
      && source.includes(".od-guide-panel { grid-template-columns: 1fr;"),
    'SVG illustrations should use theme-adaptive fills and responsive layouts');
  }
  console.log('client UI contract ok: adaptive theme tokens, detail nav row, in-flight actions, touch rename, About page, privacy, feedback, developer contact, illustrated newcomer onboarding');
} finally {
  delete globalThis.__OMICSDS_CLIENT_TEST__;
  delete globalThis.window;
}
