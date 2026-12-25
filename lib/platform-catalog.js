// Read-only catalog fetch from the project repository; never auto-load plugin code.
import { createHash } from 'node:crypto';
import { readResponseBounded } from './bounded-response.js';
import { proxyAwareFetch } from './proxy-fetch.js';

const ROOT = 'https://github.com/Britneycode/dsh-fish-soul-platforms';
export const REGISTRY_COMMIT = 'a024a4f1f2386b431f1bd15531a0ba34eeb9e018';
export const REGISTRY_SHA256 = '23a2b66a39c8b86acd7a55714949eff91e9721e4e525973e828e64fc8c369546';
const REGISTRY = `https://raw.githubusercontent.com/Britneycode/dsh-fish-soul-platforms/${REGISTRY_COMMIT}/registry.json`;
// #490：raw.githubusercontent.com 在部分网络下不可达时，退到 GitHub Contents API 取同一 commit 的同一份文件。
// 两个源都必须通过下面同一套大小上限与固定 SHA-256 校验，换源不降级完整性。
const REGISTRY_API = `https://api.github.com/repos/Britneycode/dsh-fish-soul-platforms/contents/registry.json?ref=${REGISTRY_COMMIT}`;
const CATALOG_SOURCES = [
 { label: 'raw.githubusercontent.com', url: REGISTRY, accept: 'application/json' },
 { label: 'api.github.com', url: REGISTRY_API, accept: 'application/vnd.github.raw+json' }
];
const SHA256_RE = /^[0-9a-f]{64}$/u;
export const CATALOG_ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
export const NPM_NAME_RE = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/u;
export const EXACT_VER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u;
const validText = (value, max) => typeof value === 'string' && value.length > 0 && value.length <= max && value.trim() === value && !/[\x00-\x1f\x7f]/u.test(value);
const validPath = (value) => typeof value === 'string' && value.length <= 400 && /^(?:[a-z0-9][a-z0-9._-]*)(?:\/[a-z0-9][a-z0-9._-]*)*$/u.test(value) && value.split('/').every((part) => part !== '.' && part !== '..');

function parseInstall(raw) {
 if (raw === undefined) return null;
 if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('invalid install');
 if (typeof raw.npm !== 'string' || raw.npm.length > 214 || !NPM_NAME_RE.test(raw.npm) || raw.npm === 'dsh-fish-soul' || raw.npm.startsWith('@deepseek-ai/')) throw new Error('invalid install npm');
 if (typeof raw.version !== 'string' || raw.version.length > 64 || !EXACT_VER_RE.test(raw.version)) throw new Error('invalid install version');
 return { npm: raw.npm, version: raw.version };
}

function normalize(data) {
 if (!data || data.schemaVersion !== 1 || !Array.isArray(data.plugins) || data.plugins.length > 200) throw new Error('invalid catalog');
 const seen = new Set();
 return data.plugins.map((p) => {
  if (!p || typeof p !== 'object' || typeof p.id !== 'string' || p.id.length > 60 || !CATALOG_ID_RE.test(p.id) || seen.has(p.id)
   || !validText(p.name, 80) || !validText(p.summary, 300) || !['dsh-tool', 'fish-platform'].includes(p.kind) || !['experimental', 'stable'].includes(p.status)
   || !Array.isArray(p.capabilities) || p.capabilities.length === 0 || p.capabilities.some((v) => !['public-read', 'private-read', 'send'].includes(v)) || new Set(p.capabilities).size !== p.capabilities.length) throw new Error('invalid entry');
  seen.add(p.id);
  const s = p.source;
  let detailsUrl;
  if (s?.type === 'local' && validPath(s.path) && s.path.startsWith('plugins/')) detailsUrl = `${ROOT}/tree/${REGISTRY_COMMIT}/${s.path}`;
  else if (s?.type === 'github' && typeof s.repository === 'string' && /^https:\/\/github\.com\/[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_-][A-Za-z0-9_.-]{0,99}$/u.test(s.repository) && /^[0-9a-f]{40}$/u.test(s.commit) && validPath(s.path)) detailsUrl = `${s.repository}/tree/${s.commit}/${s.path}`;
  else throw new Error('invalid source');
  const install = parseInstall(p.install);
  return { id: p.id, name: p.name, kind: p.kind, status: p.status, capabilities: p.capabilities, summary: p.summary, detailsUrl, sourceType: s.type, ...(install ? { install } : {}) };
 });
}

/** 加载失败时固定给用户的提示；具体原因另放 reason，方便排查（#490）。 */
const CATALOG_ERROR = '目录暂时不可用，请检查网络后重试。';

async function fetchCatalogSource(fetchImpl, source, expectedSha256) {
 let response;
 try {
  response = await fetchImpl(source.url, { redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(8000), headers: { accept: source.accept } });
 } catch (error) {
  const name = String(error?.name ?? '');
  const reason = name === 'TimeoutError' || name === 'AbortError'
   ? `${source.label} 请求超时（8 秒）`
   : `无法连接 ${source.label}（网络不通或被拦截）`;
  return { ok: false, reason };
 }
 if (!response.ok) {
  await response.body?.cancel().catch(() => {});
  return { ok: false, reason: `${source.label} 返回 HTTP ${response.status}` };
 }
 let bytes;
 try {
  bytes = await readResponseBounded(response, 256 * 1024);
 } catch {
  return { ok: false, reason: `读取 ${source.label} 响应失败` };
 }
 if (!bytes) return { ok: false, reason: `${source.label} 响应超过 256KB 上限` };
 const actualSha256 = createHash('sha256').update(bytes).digest('hex');
 if (actualSha256 !== expectedSha256) return { ok: false, reason: `${source.label} 内容与固定校验值不一致（上游已更新或被篡改）` };
 try {
  return { ok: true, plugins: normalize(JSON.parse(bytes.toString('utf8'))) };
 } catch {
  return { ok: false, reason: `${source.label} 目录内容格式不符合预期` };
 }
}

export async function loadPlatformCatalog(fetchImpl = proxyAwareFetch, { expectedSha256 = REGISTRY_SHA256 } = {}) {
 if (typeof expectedSha256 !== 'string' || !SHA256_RE.test(expectedSha256)) {
  return { ok: false, error: CATALOG_ERROR, reason: '本地校验值配置无效' };
 }
 const reasons = [];
 for (const [i, source] of CATALOG_SOURCES.entries()) {
  const result = await fetchCatalogSource(fetchImpl, source, expectedSha256);
  if (result.ok) return i === 0 ? result : { ...result, via: source.label };
  reasons.push(result.reason);
 }
 return { ok: false, error: CATALOG_ERROR, reason: reasons.map((r, i) => `${i === 0 ? '主源' : '备用源'}：${r}`).join('\n') };
}

export async function handlePlatformCatalogRoute({ method, path, req, send, sameOrigin, deps }) {
 if (method !== 'GET' || path !== '/platform-catalog') return false;
 if (!sameOrigin(req)) { send(403, { ok: false, error: 'forbidden' }); return true; }
 const result = await loadPlatformCatalog(
  deps?.fetchImpl,
  deps?.catalogSha256 !== undefined ? { expectedSha256: deps.catalogSha256 } : undefined
 );
 const installed = deps?.extPlatforms?.stateList?.() ?? [];
 const extra = typeof deps?.enrichCatalog === 'function' ? await deps.enrichCatalog(result) : null;
 send(200, { ...result, ...(installed.length > 0 ? { installed } : {}), ...(extra && typeof extra === 'object' ? extra : {}) });
 return true;
}
