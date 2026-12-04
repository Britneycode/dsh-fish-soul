/**
 * douyin-social-works.js —— 发布之后「读回作品 id」。
 *
 * 为什么需要它（2026-11-30 真机发现）：
 *   创作者中心点完「发布」只回 `{ ok: true }`，**不带作品 id**。而 `social_post.post_id`
 *   以前被写死成空串 ⇒ `commentPoll()` 那句「从 social_post 补回完整文案」的反查
 *   （`WHERE platform='douyin' AND post_id = ?`）永远查不到 ⇒ 那段保护是死代码 ⇒
 *   作品标题只能用列表页的「标题 + 摘要」拼接，实际显示成**标题重复两遍**。
 *
 *   真机证据：发完一条 `note/7713924450059619618`，库里 `post_id` 是空的，
 *   页面上标题是「测试一下新配置，发完就删。测试一下新配置，发完就删」。
 *
 * 两条路径：
 *   · `attachWorkId`   —— 正常发布。**必须在那把浏览器锁里调**（见下）。
 *   · `readTopWorkId`  —— 人工核实「已发布」那条路，它不在发布流程里，自己占锁。
 */

/**
 * 发布成功后读回刚发的作品 id，挂到结果上（`published.workId`）。
 *
 * 🔴 为什么必须在**发布那把锁里**调用：放锁外再读会多占一次 exclusive，
 *    直接打挂 `test/douyin-video-post.mjs` 的「发布阶段才占锁」契约
 *    （那条断言守的是「生成视频不能占着浏览器锁」，是有价值的约束，不该放宽）。
 *    而且发布完页面正好停在作品管理页，锁内读是顺路的。
 *
 * 读不到就是空串 —— 只是回到旧行为，**绝不能因此把发布判失败**（作品已经发出去了）。
 *
 * @param {{ listWorks: (n: number) => Promise<Array<{id: string}>> }} driver
 * @param {{ ok?: boolean, workId?: string }} published
 */
export async function attachWorkIdImpl(driver, published) {
	if (!published?.ok) return published;
	try {
		const works = await driver.listWorks(3);
		published.workId = Array.isArray(works) && works[0]?.id ? String(works[0].id) : '';
	} catch { /* 读不到就当没有 */ }
	return published;
}

/**
 * 读一次最新作品 id。
 * 只给「人工核实已发布」那条路径用 —— 它不在发布流程里。
 *
 * 浏览器 driver（videoNeedsBrowserLock !== false）：`listWorks` 要打开创作者中心
 *   作品管理页，必须自己占一把浏览器锁，占一次锁没有副作用。
 * hybrid / CLI driver（videoNeedsBrowserLock === false）：`listWorks` 走
 *   douyin-open-cli 的 video.list，根本不碰浏览器 —— 这时还去抢 `host.exclusive`
 *   只会白白等锁（浏览器可能压根没启动），直接读就行。
 */
export async function readTopWorkIdImpl(host, driver) {
	try {
		const works = driver?.videoNeedsBrowserLock === false
			? await driver.listWorks(3)
			: await host.exclusive('读回作品 id', () => driver.listWorks(3), { maxMs: 90_000 });
		return Array.isArray(works) && works[0]?.id ? String(works[0].id) : '';
	} catch { return ''; }
}
