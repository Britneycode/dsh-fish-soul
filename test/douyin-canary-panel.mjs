/**
 * 自动轮询的自检必须先开私信面板 —— 2026-11-30 真机排查。
 *
 * 现象：宿主重启后 `replyPaused: true`，设置页显示
 *   `canary.ok: false` / `broken: ["conversationItem"]`
 * 于是自动回复被误停，还给主人弹了一条「抖音改版了」的假警报。
 *
 * 但同一次启动里跑**手动自检**（设置页那个按钮）却是全绿的，9 个选择器全命中。
 *
 * 根因：canary 把 conversationItem 列为关键项（注释写「无论在什么页面状态都该存在」），
 * 可它其实只在**私信面板开着**时才渲染。手动自检走 driver.list() 先开了面板，
 * 所以一直是过的；pollInner 那条路径直接调 runCanary()，面板可能还停在推荐首页
 * ⇒ conversationItem = 0 ⇒ 误判「改版」⇒ replyPaused = true。
 *
 * 这和 2026-11-29 那次「快路径没开浏览器导致 canary 误报」是同一族病，
 * 当时加了 usedBrowser 判断，这次是另一条漏网：走了浏览器，但面板不一定开着。
 *
 * 修法：canaryOnce 之前先 driver.ensurePanel()（幂等，已开着直接返回）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { DouyinChannel } from '../lib/channels/douyin.js'

const keepAlive = setInterval(() => {}, 1000)
test.after(() => clearInterval(keepAlive))

/**
 * 只造出跑 canaryOnce 需要的那点东西，不启动真正的渠道。
 * canaryOnce 只碰 this.driver，所以直接挂一个假 driver 到原型方法上跑。
 */
function canaryWith(driver) {
	const fake = Object.create(DouyinChannel.prototype)
	fake.driver = driver
	return fake.canaryOnce()
}

test('自检前先开面板：ensurePanel 被调用一次', async () => {
	const calls = []
	const driver = {
		ensurePanel: async () => { calls.push('panel'); return { panelOpen: true } },
		canary: async () => { calls.push('canary'); return { ok: true, broken: [], absent: [] } }
	}
	const r = await canaryWith(driver)
	assert.deepEqual(calls, ['panel', 'canary'], '必须面板先开、再自检，顺序不能反')
	assert.equal(r.ok, true)
})

test('面板开不了也要继续自检，不能因此跳过（自检自己会报 broken）', async () => {
	const calls = []
	const driver = {
		ensurePanel: async () => { calls.push('panel'); throw new Error('窗口最小化了') },
		canary: async () => { calls.push('canary'); return { ok: false, broken: ['conversationItem'], absent: [] } }
	}
	const r = await canaryWith(driver)
	assert.deepEqual(calls, ['panel', 'canary'], 'ensurePanel 抛错也要跑到 canary')
	assert.equal(r.ok, false)
	assert.deepEqual(r.broken, ['conversationItem'], '真实的自检结论要原样返回，不能被吞成"面板开不了"')
})

test('老 driver 没有 ensurePanel 时不炸（可选链兜底）', async () => {
	const driver = {
		canary: async () => ({ ok: true, broken: [], absent: [] })
	}
	const r = await canaryWith(driver)
	assert.equal(r.ok, true)
})

test('回归守卫：canaryOnce 的实现里必须有 ensurePanel 调用', async () => {
	// 这条是防回退 —— 光靠上面三条，把 ensurePanel 那行删掉、只留 canary() 也能"通过"
	// （假 driver 的 ensurePanel 就不会被调，deepEqual 会红，但如果有人顺手把断言也改了…）
	// 所以直接看源码：这个文件里 canaryOnce 必须出现 driver.ensurePanel。
	const { readFile } = await import('node:fs/promises')
	const src = await readFile(new URL('../lib/channels/douyin-health.js', import.meta.url), 'utf8')
	const body = src.slice(src.indexOf('export async function canaryOnce('))
	const fn = body.slice(0, body.indexOf('\n}') + 2)
	assert.match(fn, /driver\.ensurePanel/, 'canaryOnce 必须先开面板再自检，否则页面停在首页时会误报改版')
})
