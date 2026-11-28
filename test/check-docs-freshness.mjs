/**
 * 交接文档跟得上版本吗 —— `docs/handoff.md` 顶部那段必须提到当前版本号。
 *
 * 为什么要有这个检查（2026-11-28）：
 *   那天 v0.19.9 发完，`docs/handoff.md` 顶部还停在 v0.19.2，`docs/architecture.md`
 *   还在描述「入站清 `recentSent`」——而这个行为恰恰在 v0.19.9 被改成了标 `stale`。
 *   文档落后一个版本不痛不痒，落后到「描述的是已经被推翻的行为」就开始误导人。
 *   人肉记不住，就让检查记住。
 *
 * 边界（很重要，别把这条读成「文档必须完美」）：
 *   - `docs/handoff.md` 在 .gitignore 里（只留本机）⇒ **CI 上根本不存在**。
 *     所以文件缺失时**跳过并明确说明**，不是失败 —— 否则 CI 会永远红。
 *   - 只检查「顶部那段」（第一个 `## ` 标题之前）有没有出现当前版本号，
 *     不检查格式、不检查内容质量 —— 那是人的事。
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const version = String(pkg.version ?? '');
assert.ok(/^\d+\.\d+\.\d+/.test(version), `package.json 的 version 不像版本号：${version}`);

const handoff = join(root, 'docs', 'handoff.md');
if (!existsSync(handoff)) {
	// CI / 新克隆的仓库里没有这个文件（.gitignore 第 37 行）。这不是失败。
	console.log('跳过：docs/handoff.md 不存在（只留本机，CI 上没有）');
	process.exit(0);
}

const text = readFileSync(handoff, 'utf8');
// 判据必须是「第一条 `## ` 标题」。别扫整段正文：
//   正文里会提到历史版本（「v0.19.2 已发版」「本轮修的是 v0.19.9 的问题」），
//   把它们算进来，检查就永远绿 —— 我第一版就写成「第一个标题之前的全部行」，
//   结果是文件开头那个 `## ` 自己也被算进「之前」，红验证根本没变红。
const lines = text.split('\n');
const firstHeadingIdx = lines.findIndex((l) => l.startsWith('## '));
assert.ok(firstHeadingIdx >= 0, 'docs/handoff.md 里一个 `## ` 标题都没有 —— 格式不对');

const head = lines[firstHeadingIdx];
assert.ok(
	head.includes(version),
	`docs/handoff.md 的第一条标题没提到当前版本 ${version} —— 发完版要把「当前状态」换成新版本，` +
	'否则下次接手的人会以为还停在旧版本。\n' +
	`现在第一条标题是：${head.trim()}`
);
console.log(`✓ 交接文档顶部跟得上版本：${version}`);
