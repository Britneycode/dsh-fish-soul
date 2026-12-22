// @ts-check
/**
 * 宿主 0.3「完整提示词」人格段的保护。
 *
 * 宿主 `dsh-persona/src/index.ts:33-63` 允许预设把 persona 配成 `complete: true`，
 * 装配时只要有这样一个段，**整个系统提示词就被它整体顶掉**
 * （`dsh-system-prompt/src/index.ts:780-815`，`presentation.sections = [completeSection]`）。
 * 宿主预置的 `chat` / `minimal` 预设都这么配，`standard` / `ptc` 没有。
 * 挂上去之后我们的 `fish-soul-persona` / `fish-soul-rules` 一起消失，
 * 而 `fish-soul` 那个 context 段还在 ⇒ 症状是「她记得所有事，但不知道自己是谁」。
 *
 * ⚠️ 插件自己的 `system-prompt/assemble` 过滤挡不住这个：宿主在 waterfall **之后**才把完整段
 * 恢复成唯一的一段（`presentation.sections = [completeSection]`），中途件改不动它。
 *
 * 解法按宿主自己的覆盖规则：`section()` 是「最近的作用域赢，同一作用域里最新注册赢」
 * （`dsh-system-prompt/src/index.ts:543-549`、`dsh-scope/src/store.ts:185-217`）。
 * 预设的 persona 段注册在**预设作用域**（agent 作用域的父），我们在**自己的 agent 作用域**
 * 里注册同名段（不带 complete）⇒ 最近的作用域赢 ⇒ 把带 complete 的那个压掉。
 * 真宿主跑过：作用域次序决定胜负（`chainLayers` 最远祖先在前、自己最后），与注册先后无关。
 *
 * 只压我们自己的 agent：别的 agent 挂在同一个预设下也不受影响（各自作用域一份）。
 */

/** 宿主 persona 前缀段的逻辑名（`dsh-system-prompt/src/index.ts:249`）。 */
export const PERSONA_PREFIX_SECTION = 'deployment:persona-prefix';

/** 同段的中央排位（`dsh-system-prompt/src/index.ts:192-194`，取值 0）。 */
export const DEPLOYMENT_PERSONA_PREFIX = 0;

/**
 * 在自己的作用域里压掉「带 complete 的人格段」，保住我们的人格卡与规则段。
 *
 * 文本给空串：宿主自己的语义就是这样 —— `dsh-persona` 的 `prefix` 文档写着
 * 「Empty text drops the section at render, matching the registry」，
 * 部署层的默认人格前缀也是 `personaPrefix: ''`（`dsh-base/cordis.patch.yml:557`）。
 * 小鱼是谁由我们自己的 `fish-soul-persona` 段回答；宿主那句通用人格不是我们的人设，
 * 插件在受限聊天会话里早就把它剥掉了（`lib/gateway-session.js` 的 stripSections）。
 *
 * 空的另一个好处：不引入 `{{model}}` 之类的变量引用 —— 严格插值下未注册的变量会让整个装配失败
 * （`dsh-system-prompt/src/index.ts:418`）。
 *
 * 注册失败只记 error，不许把整个会话注册搞崩（人格段消失是退化，建不起会话是哑掉）。
 *
 * @param {any} agentCtx
 * @param {(level: string, msg: string) => void} [log]
 * @returns {boolean} 是否注册成功（false = 宿主没有 section API，或注册被拒）
 */
export function protectAgentPersona(agentCtx, log = () => {}) {
	if (typeof agentCtx?.systemPrompt?.section !== 'function') return false;
	try {
		const order = typeof agentCtx.systemPrompt.getSectionOrder === 'function'
			? agentCtx.systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_PREFIX')
			: DEPLOYMENT_PERSONA_PREFIX;
		agentCtx.effect(() => agentCtx.systemPrompt.section({
			name: PERSONA_PREFIX_SECTION,
			order: Number.isFinite(order) ? order : DEPLOYMENT_PERSONA_PREFIX,
			text: '',
			interpolate: false,
			complete: false
		}), 'dsh-fish-soul: persona complete guard');
		return true;
	} catch (error) {
		log('error', `[fish-soul] 人格段保护挂不上：${String(error instanceof Error ? error.message : error)}`);
		return false;
	}
}
