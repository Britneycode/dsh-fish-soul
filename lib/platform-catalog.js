// Read-only catalog fetch from the project repository; never auto-load plugin code.
import { createHash } from 'node:crypto';
import { readResponseBounded } from './bounded-response.js';

const ROOT = 'https://github.com/Britneycode/dsh-fish-soul-platforms';
export const REGISTRY_COMMIT = 'a024a4f1f2386b431f1bd15531a0ba34eeb9e018';
export const REGISTRY_SHA256 = '23a2b66a39c8b86acd7a55714949eff91e9721e4e525973e828e64fc8c369546';
const REGISTRY = `https://raw.githubusercontent.com/Britneycode/dsh-fish-soul-platforms/${REGISTRY_COMMIT}/registry.json`;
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

export async function loadPlatformCatalog(fetchImpl = globalThis.fetch, { expectedSha256 = REGISTRY_SHA256 } = {}) {
 try {
  if (typeof expectedSha256 !== 'string' || !SHA256_RE.test(expectedSha256)) throw new Error('invalid integrity');
  const response = await fetchImpl(REGISTRY, { redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(8000), headers: { accept: 'application/json' } });
  if (!response.ok) { await response.body?.cancel().catch(() => {}); throw new Error('unavailable'); }
  const bytes = await readResponseBounded(response, 256 * 1024);
  if (!bytes) throw new Error('too large');
  const actualSha256 = createHash('sha256').update(bytes).digest('hex');
  if (actualSha256 !== expectedSha256) throw new Error('integrity mismatch');
  return { ok: true, plugins: normalize(JSON.parse(bytes.toString('utf8'))) };
 } catch {
  return { ok: false, error: '目录暂时不可用，请检查网络后重试。' };
 }
}

export async function handlePlatformCatalogRoute({ method, path, req, send, sameOrigin, deps }) {
 if (method !== 'GET' || path !== '/platform-catalog') return false;
 if (!sameOrigin(req)) { send(403, { ok: false, error: 'forbidden' }); return true; }
 const result = await loadPlatformCatalog(
  globalThis.fetch,
  deps?.catalogSha256 !== undefined ? { expectedSha256: deps.catalogSha256 } : undefined
 );
 const installed = deps?.extPlatforms?.stateList?.() ?? [];
 const extra = typeof deps?.enrichCatalog === 'function' ? await deps.enrichCatalog(result) : null;
 send(200, { ...result, ...(installed.length > 0 ? { installed } : {}), ...(extra && typeof extra === 'object' ? extra : {}) });
 return true;
}
