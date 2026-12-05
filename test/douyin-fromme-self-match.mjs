/**
 * 抖音私信：FIND.one(root, 'fromMe') 必须能判「root 自身」就带 isFromMe 的情况（issue #306 Fix 1）。
 *
 * 真机根因链：douyin-dm.mjs 读消息时把带 contentBox 的节点当「内层节点」过滤掉，
 * 而抖音把 isFromMe class 和 contentBox 打在**同一个元素**上 ⇒
 * 外层容器的后代里永远查不到 [class*="isFromMe"] ⇒
 * DOM 路 fromMe 恒 false（自己发的消息被当成对方说的）、
 * 发送回读探针 FINDV.one(b,'fromMe') 恒 false（发出去了也数不到）。
 *
 * 修法：pageFindHelper 的 one() 只对 'fromMe' 放开自身匹配（root.matches），
 * 其它 key 保持只查后代（否则外层容器上碰巧有语义 class 时会误命中自己）。
 *
 * 为什么跑真源码：one() 是字符串拼出来注入浏览器的（pageFindHelper），
 * 只测一个复制出来的实现证明不了「页面里跑的那份」被修了 ——
 * 这里把 pageFindHelper() 的输出原样拿出来，喂给一个假 DOM 跑。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { pageFindHelper } from '../lib/channels/vendor/douyin-bridge/selectors.mjs';

/** 把 pageFindHelper() 生成的页面脚本跑成一个真对象（与浏览器里的注入方式一致）。 */
function makeFind() {
	const src = pageFindHelper();
	assert.ok(src.includes('const one = (root, key) =>'), 'pageFindHelper 输出里要有 one()');
	// 页面脚本形如 `(() => { ...; return out; })()`，new Function 直接求值
	return new Function(`return (${src})`)();
}

/** 极简假 DOM 节点：只支持脚本实际用到的 [class*="X"] 选择器。 */
function makeEl(className, children = []) {
	return {
		className,
		children,
		matches(sel) {
			const m = /^\[class\*="([^"]+)"\]$/.exec(sel);
			if (!m) return false; // 假 DOM 只认 class 片段选择器，别的按不匹配算
			return String(this.className).includes(m[1]);
		},
		querySelector(sel) {
			for (const c of this.children) {
				if (c.matches(sel)) return c;
				const hit = c.querySelector?.(sel);
				if (hit) return hit;
			}
			return null;
		},
	};
}

const FIND = makeFind();

test('root 自身带 isFromMe class 时，one(root,"fromMe") 命中 root 自身', () => {
	// 真机 DOM：isFromMe 和 contentBox 在同一个 div 上 —— 它自己是 messageBox 的后代，
	// 但气泡过滤后传进来的 root 可能就是这个节点本身 / 或者它的祖先的后代里查不到
	// （contentBox 那层被 sized 过滤掉了， FIND.one 拿到的 box 的子孙里根本没有 isFromMe 节点，
	//  只有「box 自己」或「被过滤掉的那层」带着）。这里直接覆盖「root 自身带标记」的形态。
	const me = makeEl('bubble contentBox isFromMe');
	assert.equal(FIND.one(me, 'fromMe'), me, 'isFromMe 打在 root 自己身上时必须命中');
});

test('root 不带 isFromMe、后代带时，仍然命中后代（老行为不变）', () => {
	const child = makeEl('foo isFromMe bar');
	const root = makeEl('messageBox', [child]);
	assert.equal(FIND.one(root, 'fromMe'), child, '后代里的 isFromMe 标记照常命中');
});

test('root 和后代都没有 isFromMe 时返回 null', () => {
	const root = makeEl('messageBox', [makeEl('contentBox')]);
	assert.equal(FIND.one(root, 'fromMe'), null);
});

test('其它 key（shareCard）root 自身匹配时不命中自身 —— 只查后代', () => {
	// 🔴 放开自身匹配只对 fromMe：外层容器上碰巧带语义 class 时，
	//    若 shareCard 也判自身，会把「装着分享卡的消息容器」当成卡片本身。
	const root = makeEl('MessageItemShareAwemecontainer');
	assert.equal(FIND.one(root, 'shareCard'), null, 'shareCard 不能因为 root 自己带 class 就命中 root');
	const withChild = makeEl('messageBox', [makeEl('MessageItemShareAwemecontainer')]);
	const hit = FIND.one(withChild, 'shareCard');
	assert.ok(hit && hit !== withChild, 'shareCard 命中的是后代卡片，不是容器');
});

test('root 没有 matches 方法（非元素根）时不抛异常，退化为只查后代', () => {
	const root = {
		className: 'isFromMe',
		querySelector: () => null,
	};
	assert.equal(FIND.one(root, 'fromMe'), null, 'root.matches 不是函数时必须安全跳过');
});

console.log('douyin-fromme-self-match: all assertions passed');
