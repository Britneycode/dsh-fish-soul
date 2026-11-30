/**
 * 抖音作品「标题 / 描述」不重复 —— 2026-11-30 真机发现。
 *
 * 现象：发出去的作品标题长这样（创作者中心作品列表逐字抄的）：
 *   post_id 回填验证，发完就删。post_id 回填验证，发完就删
 *  下班顺路买吃的，在冰柜里纠结了五分钟。下班顺路买吃的，在冰柜里纠结了五分钟。 *最后拎了瓶酸奶走。
 *
 * 根因：编辑页标题和描述是两个独立的框，标题取正文第一句、描述又原样填全文
 * ⇒ 页面上「标题 + 描述」连读就把第一句念两遍。
 *
 * 修法：描述只写「标题没占用的那部分」。只削与标题逐字重合的前缀，所以不丢字。
 * 真机依据（2026-11-30 上传页探针，未点发布）：只填标题、描述空着时
 * 「发布」按钮 disabled:false，描述可以为空。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { douyinSocialDriver, noteTitle, noteBody } from '../lib/douyin-social.js'

// lib/time-util.js 的 sleep 是 unref 的：CI 上事件循环可能提前结束（douyin-page-alive.mjs 同款修法）
const keepAlive = setInterval(() => {}, 1000)
test.after(() => clearInterval(keepAlive))

// ── 纯函数 ──

test('正文就是标题那一句时，描述为空（这是真机那条重复作品的原样）', () => {
	const text = 'post_id 回填验证，发完就删'
	assert.equal(noteTitle(text), text)
	assert.equal(noteBody(text, noteTitle(text)), '')
})

test('描述去掉标题那句，后面的内容一个字不少', () => {
	const text = '今天下雨了。好想睡觉'
	assert.equal(noteTitle(text), '今天下雨了')
	assert.equal(noteBody(text, '今天下雨了'), '好想睡觉')
})

test('标题被截到 20 字时，剩下那半句留在描述里（不能因为截断就丢字）', () => {
	const text = '一'.repeat(30)
	const t = noteTitle(text)
	assert.equal(t.length, 20)
	assert.equal(noteBody(text, t), '一'.repeat(10))
})

test('没填标题（空串）时原样返回全文', () => {
	assert.equal(noteBody('今天下雨了。好想睡觉', ''), '今天下雨了。好想睡觉')
})

test('标题不是正文开头时不动（宁可重复也不丢字）', () => {
	assert.equal(noteBody('今天下雨了。好想睡觉', '别的标题'), '今天下雨了。好想睡觉')
})

test('换行分隔的正文也只削标题那一句', () => {
	const text = '标题行\n第二行'
	assert.equal(noteTitle(text), '标题行')
	assert.equal(noteBody(text, '标题行'), '第二行')
})

test('标题后面跟着逗号/括号之类也一并削掉，不留下孤零零的标点', () => {
	assert.equal(noteBody('标题，正文', '标题'), '正文')
	assert.equal(noteBody('标题！正文', '标题'), '正文')
	assert.equal(noteBody('标题\n正文', '标题'), '正文')
})

// ── 接线：prepareNote / prepareVideo 真的用上了（纯函数测试抓不住没接进去） ──

/** 图文编辑页的假浏览器：够 prepareNote 走完一条成功路径 */
function fakeNoteBrowser({ titleBox = true } = {}) {
	const br = { sessionId: 'S1', sends: [] }
	br.goto = async (url) => url
	br.eval = (expr) => {
		if (/location\.href/.test(expr)) return Promise.resolve('https://creator.douyin.com/creator-micro/content/upload?default-tab=3')
		if (/document\.body\.innerText/.test(expr)) return Promise.resolve('图片已传完')
		if (/zone-container/.test(expr)) return Promise.resolve({ x: 10, y: 10 })
		// 标题框 focus/select（scrollIntoView）—— 有框才填得进去
		if (/scrollIntoView/.test(expr)) return Promise.resolve(titleBox)
		// 「编辑页就绪」探测：有框 OR 有 contenteditable。没框时 contenteditable 还在，仍算就绪
		if (/Boolean\(/.test(expr)) return Promise.resolve(true)
		// 其余一律空串：VERIFY_JS 返回字符串，返回对象会被当成「要验证」
		return Promise.resolve('')
	}
	br.send = (method, params = {}) => {
		br.sends.push({ method, params })
		if (method === 'Runtime.evaluate' && /input\[type="file"/.test(params.expression)) {
			return Promise.resolve({ result: { objectId: 'OBJ-1' } })
		}
		return Promise.resolve({ result: {} })
	}
	return br
}

/** 视频编辑页的假浏览器：多一步转码就绪探测（VIDEO_READY_JS 要 {ok:true}） */
function fakeVideoBrowser({ titleBox = true } = {}) {
	const br = fakeNoteBrowser({ titleBox })
	br.eval = (expr) => {
		if (/location\.href/.test(expr)) return Promise.resolve('https://creator.douyin.com/creator-micro/content/upload?default-tab=1')
		if (/zone-container/.test(expr)) return Promise.resolve({ x: 10, y: 10 })
		if (/scrollIntoView/.test(expr)) return Promise.resolve(titleBox)
		// 转码就绪探测：VIDEO_READY_JS 靠 video 元素，返回 {ok:true} 才算转码完
		if (/querySelectorAll\('video'\)/.test(expr)) return Promise.resolve({ ok: true, duration: 12, src: 'https://v3.douyinvod.com/x.mp4' })
		return Promise.resolve('')
	}
	return br
}

const makeDriver = (br) => douyinSocialDriver({ running: true, browser: br }, { evalTimeoutMs: 200, waitBudgetMs: 4000, transcodeBudgetMs: 4000 });
const inserts = (br) => br.sends.filter((s) => s.method === 'Input.insertText').map((s) => s.params.text);

test('图文接线：标题填第一句，描述只填剩下的部分', async () => {
	const br = fakeNoteBrowser()
	const r = await makeDriver(br).prepareNote({ title: '今天下雨了', text: '今天下雨了。好想睡觉', file: 'a.png' })
	assert.equal(r.ok, true)
	assert.deepEqual(inserts(br), ['今天下雨了', '好想睡觉'], '描述里不能再出现「今天下雨了」')
})

test('图文接线：正文只有标题那一句时，只填标题、描述框一个字都不插', async () => {
	const br = fakeNoteBrowser()
	const r = await makeDriver(br).prepareNote({ title: '发完就删', text: '发完就删', file: 'a.png' })
	assert.equal(r.ok, true)
	assert.deepEqual(inserts(br), ['发完就删'], '描述为空就别插空串')
})

test('图文接线：标题框没找到（没填成标题）时，描述仍写全文，不能丢第一句', async () => {
	const br = fakeNoteBrowser({ titleBox: false })
	const r = await makeDriver(br).prepareNote({ title: '今天下雨了', text: '今天下雨了。好想睡觉', file: 'a.png' })
	assert.equal(r.ok, true)
	assert.deepEqual(inserts(br), ['今天下雨了。好想睡觉'], '标题没填进去，描述就必须保留全文')
})

test('视频接线：描述同样不重复标题', async () => {
	const br = fakeVideoBrowser()
	const r = await makeDriver(br).prepareVideo({ title: '今天下雨了', text: '今天下雨了。好想睡觉', file: 'a.mp4' })
	assert.equal(r.ok, true)
	assert.deepEqual(inserts(br), ['今天下雨了', '好想睡觉'])
})
