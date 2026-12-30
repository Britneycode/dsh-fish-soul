/**
 * `test/` 下「非独立套件」辅助脚本的唯一排除名单。
 *
 * 为什么单独抽出来（2026-12-30）：
 *   此前 `test/check-test-chain.mjs`（SKIP）与 `scripts/gen-docs-stats.mjs`（SUITE_EXCLUDE）各抄一份，
 *   新增辅助模块漏改一边就会造成计数或测试链自指漂移。现在两处共同引用此模块。
 */
export const NON_SUITE_FILES = new Set([
	'_tmp.mjs',
	'_wire.mjs',
	'_wire-limits-fixture.mjs',
	'_js-scan.mjs',
	'suite-exclude.mjs',
	'parallel.mjs',
	'bench-retrieval.mjs',
	'chromium-suites.mjs',
	'affected-suites.mjs',
	'smoke-v05.mjs',
	'smoke-v06.mjs',
	'smoke-v07.mjs',
	'smoke-v08.mjs',
	'smoke-v09.mjs',
	'smoke-persona.mjs',
	'smoke-social.mjs'
]);

/** 带 `test/` 前缀的路径集合（供 check-test-chain.mjs 直接查询）。 */
export const SUITE_EXCLUDE_PATHS = new Set([...NON_SUITE_FILES].map((f) => `test/${f}`));
