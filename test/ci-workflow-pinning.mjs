/**
 * 钉住「所有 GitHub Actions 与发布用 npm CLI 必须固定到具体版本，不允许浮动 tag」。
 *
 * 为什么要有这个测试（issue #414）：
 *   `actions/checkout@v4` 这种写法让上游一次「v4 重打 tag」就能把恶意代码塞进我们的 CI
 *   （典型供应链攻击面，takumi 报告过多次；GitHub 也建议 pin 到 SHA）。
 *   同理 `npm install -g npm@latest` 让 npm 包管理器本身变成浮动依赖 —— 升级时
 *   任何 breaking change（例：npm 12.x 要求 node >=22.22.2，我们的 workflow 用
 *   `node-version: 22` 不保证达到）会让发版 workflow 无声失败。
 *
 *   ⇒ 这条闸门钉住：
 *     ① 所有 workflow 里 `uses:` 必须 pin 到 40 位 commit SHA（不是 `@v4` / `@main` / `@latest`）
 *     ② 每个 SHA 后面必须有注释说明是哪个版本（如 `# v4.4.0`）—— 否则下次没人敢升级
 *     ③ release.yml 里不许出现 `npm@latest` —— 升级 npm 必须显式写版本号
 *
 *   已知兼容配对（已核对 tag 对应版本）：
 *     actions/checkout@11d5960a326750d5838078e36cf38b85af677262  # v4.4.0
 *     actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020  # v4.4.0
 *     npm@11.21.3 —— engines ^20.17.0 || >=22.9.0，workflow 的 node 22 满足
 */
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..');
const wfDir = join(root, '.github', 'workflows');
const wfFiles = readdirSync(wfDir).filter((f) => f.endsWith('.yml') || f.endsWith('.yaml'));
assert.ok(wfFiles.length > 0, '.github/workflows 里必须有 workflow 文件，否则这条闸门在空跑');

const SHA_RE = /^[0-9a-f]{40}$/;

// ① 所有 `uses:` 必须是 `<owner>/<repo>@<40 位 SHA>`（可带子路径，如 `actions/foo/bar@<sha>`）
//    注释里允许保留人类可读 tag（如 `# v4.4.0`），但 @ 后面必须是 SHA。
//    反例：`actions/checkout@v4` / `actions/setup-node@main` / `octo-org/this-repo@latest`
for (const file of wfFiles) {
	const text = readFileSync(join(wfDir, file), 'utf8');
	const lines = text.split('\n');
	lines.forEach((line, i) => {
		const m = line.match(/^\s*-?\s*uses:\s*([^\s#]+)/);
		if (!m) return;
		const ref = m[1];
		const at = ref.lastIndexOf('@');
		assert.ok(at > 0, `${file}:${i + 1} uses 缺少 @ 引用：${ref}`);
		const rev = ref.slice(at + 1);
		assert.ok(
			SHA_RE.test(rev),
			`${file}:${i + 1} uses 必须 pin 到 40 位 commit SHA（现在是 \`${rev}\`）。` +
				' 浮动 tag 让上游一次重打就能把恶意代码塞进我们的 CI —— 见 issue #414'
		);
		// ② 同行必须有 `# v…` 注释，下次升级才知道这是哪个版本
		assert.ok(
			/#\s*v?\d+\.\d+/.test(line),
			`${file}:${i + 1} pin 到 SHA 后必须在同行加 \`# vX.Y.Z\` 注释说明版本（当前行：\`${line.trim()}\`）`
		);
	});
}

// ③ release.yml 里不许出现 `npm@latest` —— 升级 npm 必须显式写版本号。
//    同样禁止 `npm@next` / `npm@nightly` 等浮动 dist-tag。
const release = readFileSync(join(wfDir, 'release.yml'), 'utf8');
assert.ok(
	!/npm@(?:latest|next|nightly|canary|beta|rc)\b/.test(release),
	'release.yml 不许用 npm@latest 等浮动 dist-tag —— ' +
		'npm CLI 本身是浮动依赖会让发版 workflow 无声失败（例：npm 12.x 要求 node >=22.22.2，我们锁 node 22 不保证达到）'
);

// 反向锚点：release.yml 必须真的在升级 npm CLI（否则上面那条「不许 latest」会被「根本没升级 npm」骗过）
assert.ok(
	/npm install -g npm@(?:\d+\.\d+\.\d+|[\^~]?\d+\.\d+\.\d+)/.test(release),
	'release.yml 必须有一行 `npm install -g npm@<具体版本>` —— ' +
		'受信任发布要求 npm >=11.5.1；改成完全不升级会回到旧 npm，照样发不出去'
);

// ④ package.json 的 typecheck 和 scripts/check-no-undef.mjs 必须 pin typescript 精确版本
const pkgJson = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
assert.match(
	String(pkgJson.scripts?.typecheck ?? ''),
	/-p typescript@\d+\.\d+\.\d+\b/,
	'package.json scripts.typecheck 必须锁定 typescript@X.Y.Z（不能用浮动 npx -p typescript）'
);
const noUndefSrc = readFileSync(join(root, 'scripts', 'check-no-undef.mjs'), 'utf8');
assert.match(
	noUndefSrc,
	/typescript@\d+\.\d+\.\d+\b/,
	'scripts/check-no-undef.mjs 必须锁定 typescript@X.Y.Z（不能用浮动 npx -p typescript）'
);

console.log(`✓ CI workflow 固定版本检查：${wfFiles.length} 个 workflow 全部 pin 到 SHA + 注释版本号；release.yml 的 npm CLI 与 typescript 均已固定到具体版本`);
