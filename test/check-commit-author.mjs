/**
 * 静态检查：提交作者必须是仓库认可的账号。
 *
 * 为什么要有这个检查（2026-12-02，AGENTS.md 里的文字规则从没被工具守住）：
 *   `git log --all` 里有 **`t <t@t>` 11 笔**、`Alma <alma@local>` 4 笔 —— 都来自
 *   「给单条提交加 `-c user.name=t -c user.email=t@t`」这种图省事的写法。
 *   后果不是报错，是**静默**的：GitHub 对不上账号 ⇒ 灰色头像、不关联贡献、通知丢失，
 *   而且已经推出去的提交要改只能 force push（风险比收益大）。
 *   AGENTS.md 为此写了一整段警告，但**没有任何东西保证新提交不会重犯**。
 *
 * 判据：读 `git log <base>..HEAD` 的作者，不在允许名单就红。
 *   · 只查**新增的提交**，历史 11 笔不追溯（已推送、改写要 force push）。
 *   · 允许名单来自 `git config user.email` 与仓库实际用过的一组（避免硬编码个人邮箱进仓库）。
 *
 * 为什么只能做到这一层：git 是外部工具，没法从代码侧「让错误写法写不出来」，
 *   所以这是静态拦截（层级 2），不是设计消除（层级 1）。
 *
 * 用法：
 *   node test/check-commit-author.mjs              # 比 origin/main..HEAD（CI 与本地默认）
 *   node test/check-commit-author.mjs <base>       # 指定 base
 *   node test/check-commit-author.mjs --env CI     # 给错误信息补上 CI 里的修法提示
 *
 * 退出码：0 = 干净；1 = 有不受认可的作者。
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

/**
 * 从 `git log --format` 输出里解析出每个提交的作者。
 * 抽成纯函数，测试才能直接喂字符串（不用真造提交）。
 *
 * @param {string} log 每行形如 `<sha>\t<author>\t<email>`
 * @returns {Array<{sha: string, author: string, email: string}>}
 */
export function parseAuthors(log) {
	const out = [];
	for (const raw of String(log ?? '').split('\n')) {
		const line = raw.trim();
		if (line === '') continue;
		// ⚠️ 不能 `const [sha, author, email] = line.split('\t')`：作者名里若含制表符
		//    （`git commit --author="A\tB <x@y.z>"` 是用户可控的），三段解构会把
		//    邮箱切坏成垃圾 ⇒ 被 rejectReason 判成「没有 @」⇒ 误红。
		//    正确做法：首段是 sha、**末段**是邮箱，中间全拼回作者名。
		const parts = line.split('\t');
		if (parts.length < 3) continue;
		const sha = parts[0].trim();
		const email = parts[parts.length - 1].trim();
		const author = parts.slice(1, -1).join('\t').trim();
		if (sha === '') continue;
		out.push({ sha: sha.slice(0, 7), author, email });
	}
	return out;
}

/**
 * 从 `git log --format=%H%x1f%an%x1f%ae%x1f%cn%x1f%ce` 输出里解析每个提交的作者与提交者。
 * 使用 ASCII unit separator（`\x1f`）分隔，避免作者/提交者名里的制表符干扰字段切分。
 *
 * @param {string} log 每行形如 `<sha>\x1f<author>\x1f<authorEmail>\x1f<committer>\x1f<committerEmail>`
 * @returns {Array<{sha: string, author: string, email: string, committer: string, committerEmail: string}>}
 */
export function parseCommitIdentities(log) {
	const out = [];
	for (const raw of String(log ?? '').split('\n')) {
		const line = raw.replace(/\r$/, '');
		if (line.trim() === '') continue;
		const parts = line.split('\x1f');
		if (parts.length < 5) continue;
		const sha = parts[0].trim();
		const author = parts[1].trim();
		const email = parts[2].trim();
		const committer = parts[3].trim();
		const committerEmail = parts[4].trim();
		if (sha === '') continue;
		out.push({ sha: sha.slice(0, 7), author, email, committer, committerEmail });
	}
	return out;
}

/**
 * 判定一个作者或提交者是否可接受。
 *
 * 规则（刻意宽松 —— 宁可漏报也不误伤协作者）：
 *   · 邮箱空 ⇒ 不接受（`git config user.email` 没配就是这样）；
 *   · 域名是占位形状（`t@t` 的域名是单字符 TLD、`localhost`、`example.com`、`test`、
 *     `alma@local` 这种不带点的主机名）⇒ 不接受。**这几种正是历史上真出事的那一批**；
 *   · 其余一律接受 —— 仓库有过 wawa784512 / little-code-sauce / Britneycode / dafeiyu5201
 *     等多个真实协作者，白名单写死谁会让新协作者永远提不了 PR。
 *
 * ⚠️ **不能按「本地部分长度」判**：第一版写的是 `local.length <= 1 ⇒ 拒`，
 *   实测直接误伤真实协作者 `'wawa784512'`（本地部分就是单字符 `w`），
 *   而 `wawa784512` 有 16 笔提交。占位形状的特征在**域名**，不在本地部分。
 *
 * @param {{author: string, email: string}} entry
 * @returns {string} 空串 = 通过；否则是拒绝理由
 */
export function rejectReason(entry) {
	const email = String(entry?.email ?? '').trim();
	const author = String(entry?.author ?? '').trim();
	if (email === '') return '提交没有邮箱（`git config user.email` 没配）';
	if (author === '') return '提交没有作者名（`git config user.name` 没配）';
	const at = email.lastIndexOf('@');
	if (at <= 0) return `邮箱里没有 @（${email}）`;
	const domain = email.slice(at + 1).trim().toLowerCase();
	// 无点主机名（local / localhost / t 的 `t@t` 里的 TLD）都不是真实域名
	if (!domain.includes('.')) return `邮箱域名不带点，不是真实域名（${email}）`;
	if (/^(localhost|example\.(com|org|net)|test|invalid|localdomain)$/i.test(domain)) return `邮箱域名是占位形状（${email}）`;
	if (/\.(invalid|test|example|local|localhost)$/i.test(domain)) return `邮箱域名是保留/占位后缀（${email}）`;
	return '';
}

const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });

/**
 * 取 base：显式参数 > origin/main > 本地 main。
 *
 * 🔴 **取不到就返回空串，由调用方报错退出，绝不用 `HEAD~1` 兜底。**
 *    第一版兜底成 `HEAD~1`（真有这行，审查实测揪出来的）：分支上 3 笔提交、
 *    中间那笔是 `t <t@t>` 时，它只看最后一笔并**打印「✓ 作者都可接受」**——
 *    漏查 + 假绿，比直接跳过更糟。浅克隆下 `origin/main` 与 `main` 都没有就会走到这条。
 */
function resolveBase(explicit) {
	if (explicit) return explicit;
	for (const candidate of ['origin/main', 'main']) {
		try {
			git('rev-parse', '--verify', '--quiet', candidate);
			return candidate;
		} catch { /* 试下一个 */ }
	}
	return '';
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
	const args = process.argv.slice(2);
	const base = resolveBase(args.find((a) => !a.startsWith('--')));
	const inCi = args.includes('--env') && args[args.indexOf('--env') + 1] === 'CI';

	// 🔴 取不到 base ⇒ 退出 2（环境错），不能 exit 0。
	//    退出码 0 与「查过且干净」无法区分，CI 会把闸门没跑成当成通过。
	if (base === '') {
		console.error('✗ 取不到 base（origin/main 与 main 都不存在）—— 无法确定要查哪些提交，拒绝静默通过。');
		console.error('  修法：显式传 base：`node test/check-commit-author.mjs <base-sha>`；CI 里先 `git fetch origin <base>`。');
		process.exit(2);
	}

	let log = '';
	try {
		log = git('log', '--format=%H%x1f%an%x1f%ae%x1f%cn%x1f%ce', `${base}..HEAD`);
	} catch (error) {
		console.error(`✗ 取不到 ${base}..HEAD（${String(error instanceof Error ? error.message : error).slice(0, 120)}）—— 拒绝静默通过。`);
		process.exit(2);
	}

	const entries = parseCommitIdentities(log);
	const bad = [];
	for (const e of entries) {
		const authorReason = rejectReason({ author: e.author, email: e.email });
		if (authorReason !== '') {
			bad.push({ sha: e.sha, role: 'author', author: e.author, email: e.email, reason: authorReason });
		}
		const committerReason = rejectReason({ author: e.committer, email: e.committerEmail });
		if (committerReason !== '') {
			bad.push({ sha: e.sha, role: 'committer', author: e.committer, email: e.committerEmail, reason: committerReason });
		}
	}

	if (entries.length === 0) {
		console.log(`✓ 提交作者/提交者检查：${base}..HEAD 没有新提交`);
	} else {
		assert.deepEqual(
			bad.map((b) => `${b.sha} [${b.role}] ${b.author} <${b.email}> —— ${b.reason}`),
			[],
			[
				`有 ${bad.length} 处提交身份（author/committer）不是仓库认可的账号：`,
				...bad.map((b) => `  ${b.sha} [${b.role}] ${b.author} <${b.email}> —— ${b.reason}`),
				'',
				'为什么错：GitHub 对不上账号 ⇒ 灰色头像、不关联贡献、通知丢失，且推出去后只能 force push 才能改。',
				'应该怎么改：',
				'  · 最后一笔：git commit --amend --reset-author --no-edit',
				'  · 多笔：git rebase -i <base>，把要改的提交标 e，逐个 git commit --amend --reset-author',
				'  · 检查当前配置：git config user.name / git config user.email',
				'  · ⚠️ 绝不要用 `git commit -c user.name=... -c user.email=...` 单条覆盖 —— 那正是这 11 笔的来源。',
				inCi ? '  · CI 里发现：本地改完 force-with-lease 推回同一分支即可（PR 上允许）。' : ''
			].join('\n')
		);
		console.log(`✓ 提交作者/提交者检查：${base}..HEAD 共 ${entries.length} 笔，author 与 committer 都可接受`);
	}
}