// Read-only catalog from the project repository; never load plugin code.
import { readResponseBounded } from './bounded-response.js';

const ROOT = 'https://github.com/Britneycode/dsh-fish-soul-platforms';
const REGISTRY = 'https://raw.githubusercontent.com/Britneycode/dsh-fish-soul-platforms/main/registry.json';
const validText = (value, max) => typeof value === 'string' && value.length > 0 && value.length <= max && value.trim() === value && !/[\x00-\x1f\x7f]/u.test(value);
const validPath = (value) => typeof value === 'string' && value.length <= 400 && /^(?:[a-z0-9][a-z0-9._-]*)(?:\/[a-z0-9][a-z0-9._-]*)*$/u.test(value) && value.split('/').every((part) => part !== '.' && part !== '..');

function normalize(data) {
 if (!data || data.schemaVersion !== 1 || !Array.isArray(data.plugins) || data.plugins.length > 200) throw new Error('invalid catalog');
 const seen = new Set();
 return data.plugins.map((p) => {
  if (!p || typeof p !== 'object' || typeof p.id !== 'string' || p.id.length > 60 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(p.id) || seen.has(p.id)
   || !validText(p.name, 80) || !validText(p.summary, 300) || !['dsh-tool', 'fish-platform'].includes(p.kind) || !['experimental', 'stable'].includes(p.status)
   || !Array.isArray(p.capabilities) || p.capabilities.length === 0 || p.capabilities.some((v) => !['public-read', 'private-read', 'send'].includes(v)) || new Set(p.capabilities).size !== p.capabilities.length) throw new Error('invalid entry');
  seen.add(p.id);
  const s = p.source;
  let detailsUrl;
  if (s?.type === 'local' && validPath(s.path) && s.path.startsWith('plugins/')) detailsUrl = `${ROOT}/tree/main/${s.path}`;
  else if (s?.type === 'github' && typeof s.repository === 'string' && /^https:\/\/github\.com\/[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_-][A-Za-z0-9_.-]{0,99}$/u.test(s.repository) && /^[0-9a-f]{40}$/u.test(s.commit) && validPath(s.path)) detailsUrl = `${s.repository}/tree/${s.commit}/${s.path}`;
  else throw new Error('invalid source');
  return { id: p.id, name: p.name, kind: p.kind, status: p.status, capabilities: p.capabilities, summary: p.summary, detailsUrl };
 });
}

export async function loadPlatformCatalog(fetchImpl = globalThis.fetch) {
 try {
  const response = await fetchImpl(REGISTRY, { redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(8000), headers: { accept: 'application/json' } });
  if (!response.ok) { await response.body?.cancel().catch(() => {}); throw new Error('unavailable'); }
  const bytes = await readResponseBounded(response, 256 * 1024);
  if (!bytes) throw new Error('too large');
  return { ok: true, plugins: normalize(JSON.parse(bytes.toString('utf8'))) };
 } catch {
  return { ok: false, error: '目录暂时不可用，请检查网络后重试。' };
 }
}

export async function handlePlatformCatalogRoute({ method, path, req, send, sameOrigin, deps }) {
 if (method !== 'GET' || path !== '/platform-catalog') return false;
 if (!sameOrigin(req)) { send(403, { ok: false, error: 'forbidden' }); return true; }
 const result = await loadPlatformCatalog();
 const installed = deps?.extPlatforms?.stateList?.() ?? [];
 send(200, installed.length > 0 ? { ...result, installed } : result);
 return true;
}
