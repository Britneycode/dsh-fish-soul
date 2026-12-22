// @ts-check
/**
 * lib/hostdeps.mjs —— 从宿主那棵树里取 `@deepseek-ai/*`（拿不到就退到"自己的依赖"）
 * ============================================================================
 * 🔴 为什么要有它（2026-10-16 一位用户递来的完整报告，本机也复现了）：
 *   `index.js` 顶部裸 import `@deepseek-ai/schemastery` 和 `@deepseek-ai/dsh-tools`，
 *   而它们在 package.json 里是 **optional peer** ⇒ 桌面版 profile（`autoInstallPeers: false`）
 *   **永远不装它们** ⇒ 插件整条不激活，DSH 只留一句
 *   `warning: 1 entry did not activate … failed to import` ✓
 *   （web profile 上之所以一直没事，是因为 profile 树里恰好有别的插件把它们 hoist 上来了 —— 这是运气 ✗）
 *   ⚠️ `dsh-tools` 自己还有 7 个顶层 import、其中 4 个是 peer ⇒ 光把它装上也救不回来 ✗。
 *
 * ⭐ 策略（两条一起走）：
 *   ① **优先从宿主那棵树里解析**（跟宿主用同一份，行为最一致）；
 *   ② 解析不到就 **bare import**（靠我们自己 package.json 的 `dependencies` 装一份保底）；
 *   ③ `schemastery` 彻底拿不到 ⇒ 返回 null，**插件照常加载**（只是没有 Config、设置页降级）——
 *      **绝不因为一个 import 就让整条插件不激活** ✗✓。
 * ============================================================================
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { randomUUID } from 'node:crypto'

/** 插件自己那棵树（`dependencies` 装出来的那份）—— 用模块位置算，别依赖 cwd */
const SELF_MODULES = join(dirname(fileURLToPath(import.meta.url)), '..', 'node_modules', '@deepseek-ai')

/** 可能藏着宿主 `@deepseek-ai` 包的地方（不写死某一台机器，按可能性排序） */
export function candidateRoots() {
  const out = []
  const push = (p) => { if (p && !out.includes(p)) out.push(p) }
  push(process.env.DSH_HOST_MODULES)

  const appdata = process.env.APPDATA
  if (appdata) {
    const npm = join(appdata, 'npm', 'node_modules')
    push(join(npm, '@deepseek-ai', 'dsh', 'node_modules', '@deepseek-ai'))
    push(join(npm, '@deepseek-ai'))
    // 桌面版可能叫别的包名（dsh-desktop / dsh-next…）⇒ 逐个看它们的 node_modules
    try {
      for (const n of readdirSync(join(npm, '@deepseek-ai'))) {
        push(join(npm, '@deepseek-ai', n, 'node_modules', '@deepseek-ai'))
      }
    } catch { /* 没有就算了 */ }
  }
  push('/usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai')
  push('/usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai')
  push('/usr/local/lib/node_modules/@deepseek-ai')
  push('/usr/lib/node_modules/@deepseek-ai')

  // profile 树：有些机器上这些包是被别的插件 hoist 到 profile 根上的
  try {
    const dshHome = process.env.DSH_HOME || join(homedir(), '.dsh')
    for (const p of readdirSync(join(dshHome, 'profiles'))) {
      push(join(dshHome, 'profiles', p, 'node_modules', '@deepseek-ai'))
    }
  } catch { /* 没有就算了 */ }

  // 插件自己那份（package.json 的 dependencies 装出来的）—— 放最后，前面优先"跟宿主同一份"
  push(SELF_MODULES)
  return out
}

/**
 * 宿主可能占着的目录线索（只在「拿不到 schemastery」时用来把话说清楚，**不做 asar 解包**）。
 *
 * 🔴 为什么要有它（2026-12-11）：`candidateRoots()` 只找真实目录，而桌面版把宿主包打进
 * `resources/app.asar` ⇒ 普通 Node 的 `import` 读不了 asar，契约检查第 ④ 步只能跳过。
 * 旧输出只有一句「未检出宿主包」，看起来像「没有宿主」，实际是「宿主在，只是看不见」——
 * 这里把能证明宿主存在的位置列出来，让检查器提示 DSH_SCHEMASTERY_PATH 而不是静默绿。
 *
 * @returns {string[]} 证据描述（空数组 = 没找到宿主痕迹）
 */
export function hostTreeEvidence() {
  const out = []
  const push = (s) => { if (s && !out.includes(s)) out.push(s) }

  // ① 显式指定（app 根目录或 asar 文件本身）
  const appPath = String(process.env.DSH_HOST_APP ?? '').trim()
  if (appPath) {
    if (/\.asar$/i.test(appPath)) { if (existsSync(appPath)) push(appPath) }
    else {
      const asar = join(appPath, 'resources', 'app.asar')
      if (existsSync(asar)) push(asar)
      else if (existsSync(appPath)) push(appPath)
    }
  }

  // ② 运行在 Electron 主进程里时（resources 目录是现成的）
  const resPath = String(process.resourcesPath ?? '').trim()
  if (resPath) {
    const asar = join(resPath, 'app.asar')
    if (existsSync(asar)) push(asar)
  }

  // ③ Electron 安装器留下的痕迹：Windows 注册表 / macOS、Linux 的常规安装根
  for (const asar of installedAppAsars()) push(asar)

  // ④ 全局 npm 里的 dsh 包（宿主已装，但 @deepseek-ai 不在候选根里）
  const appdata = process.env.APPDATA
  if (appdata) {
    const dshPkg = join(appdata, 'npm', 'node_modules', '@deepseek-ai', 'dsh')
    if (existsSync(dshPkg)) push(dshPkg)
  }

  // ⑤ 候选根里真实存在的宿主树（缺的只是 schemastery 这一个包）
  for (const root of candidateRoots()) {
    if (root === SELF_MODULES) continue
    if (existsSync(root)) push(root)
  }
  return out
}

/** Electron 应用的 resources/app.asar 位置（按平台有界扫描，找不到返回空） */
function installedAppAsars() {
  const out = []
  const push = (p) => { if (existsSync(p) && !out.includes(p)) out.push(p) }

  if (process.platform === 'win32') {
    // NSIS 安装器会把 InstallLocation 写进卸载表（本机就装在 D:\App，不在默认目录）
    const uninstallKeys = [
      'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
      'HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
      'HKLM\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
    ]
    for (const key of uninstallKeys) {
      let text = ''
      try {
        text = execFileSync('reg', ['query', key, '/s'], {
          encoding: 'latin1', timeout: 5000, windowsHide: true, maxBuffer: 4 * 1024 * 1024,
        })
      } catch { /* 注册表不可读就算了 */ }
      for (const m of text.matchAll(/InstallLocation\s+REG_[A-Z_]+\s+(.+?)\r?$/gm)) {
        const loc = m[1].trim()
        if (loc) push(join(loc, 'resources', 'app.asar'))
      }
    }
    return out
  }

  const bases = process.platform === 'darwin'
    ? ['/Applications', join(homedir(), 'Applications')]
    : ['/opt', '/usr/lib']
  for (const base of bases) {
    try {
      for (const name of readdirSync(base)) {
        push(join(base, name, 'resources', 'app.asar'))
        push(join(base, name, 'Contents', 'Resources', 'app.asar'))
      }
    } catch { /* 没有就算了 */ }
  }
  return out
}

/** 按包的 exports['.'] 找入口文件，返回 file:// URL */
function entryUrlFor(root, name) {
  try {
    const dir = join(root, name)
    const pkgFile = join(dir, 'package.json')
    if (!existsSync(pkgFile)) return null
    const pkg = JSON.parse(readFileSync(pkgFile, 'utf8'))
    const dot = pkg.exports?.['.']
    const rel = typeof dot === 'string'
      ? dot
      : (dot?.import || dot?.default || pkg.module || pkg.main)
    if (!rel) return null
    const file = join(dir, String(rel).replace(/^\.\//, ''))
    return existsSync(file) ? pathToFileURL(file).href : null
  } catch { return null }
}

/** 试从宿主树里 import 一个包；拿不到返回 null（失败原因写进 notes，方便远程排查） */
async function fromHostTree(name, log) {
  const fails = []
  for (const root of candidateRoots()) {
    if (root === SELF_MODULES) continue          // 自己那份交给下面的 bare import 处理
    const url = entryUrlFor(root, name)
    if (!url) continue
    try {
      const mod = await import(url)
      log(`${name}：从宿主树取到（${url.replace(/^file:\/\/\//, '')}）`)
      return mod
    } catch (e) { fails.push(`${e?.code || 'ERR'}:${root}`) }
  }
  if (fails.length) log(`${name}：宿主树里都不行（${fails.slice(0, 3).join(' ')}）`)
  return null
}

/** 兜底：这是**我们自己的等价实现**，只在拿不到宿主的 dsh-tools 时用 */
function localDefineTool(options, log) {
  // 宿主的 defineTool 会做 spec→JSONSchema 转换 + 参数校验；我们的 parameters / output.schema
  // **本来就是标准 JSON Schema**（2026-10-14 那次 additionalProperties 报错就是被它校验出来的），
  // 所以这里只补一条同样的校验，别的原样返回。
  const check = (schema, where) => {
    if (!schema || typeof schema !== 'object') return
    if (schema.type === 'object' && schema.additionalProperties === undefined) {
      throw new Error(`defineTool(${options.name}): ${where} 是 object 却没写 additionalProperties`)
    }
    for (const [k, v] of Object.entries(schema.properties || {})) check(v, `${where}.properties.${k}`)
  }
  check(options.parameters, 'parameters')
  check(options.output?.schema, 'output.schema')
  log?.(`dsh-tools 拿不到 —— 用本地等价实现顶上了（工具 ${options.name}）`)
  return options
}

/** 包一层宿主 defineTool：只在"不收 JSON Schema"这类报错时退回本地等价实现，其他报错照常抛 */
export function wrapHostDefineTool(hostDefineTool, log) {
  if (typeof hostDefineTool !== 'function') return (options) => localDefineTool(options, log)
  return (options) => {
    try { return hostDefineTool(options) }
    catch (e) {
      if (!/value schema|unsupported JSON schema/i.test(String(e?.message ?? e))) throw e
      return localDefineTool(options, log)
    }
  }
}

/**
 * 取回宿主半端要用的一点点东西
 * @returns {Promise<{z:any, defineTool:Function|null, createUserMessage:Function|null, notes:string[]}>}
 */
export async function loadHostDeps() {
  const notes = []
  const log = (m) => notes.push(m)

  // ① schemastery（Config 要用；宿主设置层要用**它自己那份**读 volatile 字段）
  let zMod = await fromHostTree('schemastery', log)
  if (!zMod) {
    try { zMod = await import('@deepseek-ai/schemastery'); log('schemastery：宿主树里没有，用自己依赖里那份') }
    catch (e) { log(`⚠️ schemastery 彻底拿不到（${e?.code || ''} ${String(e?.message || '').slice(0, 120)}）—— 这一份插件没有 Config，设置页会降级（插件本体照常跑）`) }
  }
  const z = zMod?.default ?? zMod ?? null

  // ② dsh-tools 的 defineTool（拿不到就用本地等价实现 —— 这是本次桌面版修复的关键一步）
  let defineTool = null
  let dtMod = await fromHostTree('dsh-tools', log)
  if (!dtMod) {
    try { dtMod = await import('@deepseek-ai/dsh-tools'); log('dsh-tools：宿主树里没有，用自己依赖里那份') }
    catch (e) { log(`dsh-tools 拿不到（${e?.code || ''}）—— 用本地等价实现顶上`); dtMod = null }
  }
  // 新版宿主的 defineTool 只收 value schema（schemastery 那种），拿我们的标准 JSON Schema 会报
  // "unsupported JSON schema: parameters.type must be a value schema object"。ctx.tools.register 本身收
  // JSON Schema，所以只在这种报错时退回本地等价实现；其他报错照常抛。
  defineTool = wrapHostDefineTool(dtMod?.defineTool, log)

  // ③ dsh-llm 的 createUserMessage（2026-10-20 补：原来这一条是裸 import，
  //    在没装它的机器上会让整条插件不激活 ⇒ DSH 把 bundle 条目直接摘掉、页面 404）
  /** @type {any} */
  let createUserMessage = null
  let llmMod = await fromHostTree('dsh-llm', log)
  if (!llmMod) {
    try { llmMod = await import('@deepseek-ai/dsh-llm'); log('dsh-llm：宿主树里没有，用自己依赖里那份') }
    catch (e) { log(`dsh-llm 拿不到（${e?.code || ''}）—— 用本地等价实现顶上`); llmMod = null }
  }
  createUserMessage = llmMod?.createUserMessage || ((payload) => {
    const p = payload && typeof payload === 'object' ? payload : {}
    const msg = { id: randomUUID(), role: 'user', content: Array.isArray(p.content) ? p.content : [] }
    if (p.source !== undefined) msg.source = p.source
    return msg
  })

  return { z, defineTool, createUserMessage, notes }
}
