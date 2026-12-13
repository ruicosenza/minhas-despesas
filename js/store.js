// Estado local (localStorage) + sincronização com um arquivo JSON no Google Drive.
// Cada lançamento tem `u` (momento da última alteração). Exclusões viram {del:1,u}.
// Na sincronização, local e Drive são mesclados registro a registro: vence o `u` maior.
// cfg é mesclado chave a chave usando cfgU.
import * as drive from './drive.js';

const LS = 'desp.state';
const listeners = new Set();
let S = blank();
let syncing = null, timer = null;
export const status = { state: 'local', msg: '', last: null };

function blank() { return { app: 'minhas-despesas', schema: 1, tx: {}, cfg: {}, cfgU: {}, fileId: null, remoteVersion: null, dirty: false }; }

export function load() {
  try { const s = JSON.parse(localStorage.getItem(LS)); if (s && s.tx) S = { ...blank(), ...s }; } catch (e) {}
  status.last = S.lastSync || null;
}
function persist() { try { localStorage.setItem(LS, JSON.stringify(S)); } catch (e) { console.warn('localStorage cheio', e); } }
function emit() { for (const f of listeners) f(); }
export const onChange = f => listeners.add(f);

// ---------- leitura ----------
export function txList() { const out = []; for (const id in S.tx) { const x = S.tx[id]; if (!x.del) out.push({ id, ...x }); } return out; }
export const getTx = id => (S.tx[id] && !S.tx[id].del) ? { id, ...S.tx[id] } : null;
export const cfg = () => S.cfg;
export const isEmpty = () => !Object.keys(S.tx).length;
export const newId = () => 'm' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

// ---------- escrita ----------
function clean(x) { const { id, _t, _r, ...b } = x; return b; }
let lastU = 0;
const stamp = () => { const n = Math.max(Date.now(), lastU + 1); lastU = n; return n; };
function changed() { S.dirty = true; persist(); emit(); schedule(); }

export function putTx(id, x) { S.tx[id] = { ...clean(x), u: stamp() }; changed(); }
export function putMany(list) { for (const [id, x] of list) S.tx[id] = { ...clean(x), u: stamp() }; if (list.length) changed(); }
export function delTx(id) { if (!S.tx[id]) return; S.tx[id] = { del: 1, u: stamp() }; changed(); }
export function delMany(ids) { for (const id of ids) if (S.tx[id]) S.tx[id] = { del: 1, u: stamp() }; if (ids.length) changed(); }
export function setCfg(key, val) { S.cfg = { ...S.cfg, [key]: val }; S.cfgU = { ...S.cfgU, [key]: stamp() }; changed(); }

// ---------- mesclagem ----------
function merge(a, b) {
  const tx = { ...a.tx };
  for (const id in b.tx || {}) { const r = b.tx[id], l = tx[id]; if (!l || (r.u || 0) > (l.u || 0)) tx[id] = r; }
  const cfg = { ...a.cfg }, cfgU = { ...a.cfgU };
  for (const k in b.cfg || {}) { if (!(k in cfg) || ((b.cfgU || {})[k] || 0) > (cfgU[k] || 0)) { cfg[k] = b.cfg[k]; cfgU[k] = (b.cfgU || {})[k] || 0; } }
  return { tx, cfg, cfgU };
}
const payload = () => ({ app: 'minhas-despesas', schema: 1, savedAt: new Date().toISOString(), tx: S.tx, cfg: S.cfg, cfgU: S.cfgU });

// Mescla um backup (arquivo .json) no estado atual.
export function importBackup(obj) {
  if (!obj || obj.app !== 'minhas-despesas' || typeof obj.tx !== 'object') throw new Error('Arquivo não é um backup do Minhas despesas');
  const before = txList().length;
  const m = merge(S, obj);
  S = { ...S, ...m };
  changed();
  return txList().length - before;
}
export const exportBackup = () => payload();

// ---------- sincronização ----------
function setStatus(state, msg = '') { status.state = state; status.msg = msg; emit(); }
function schedule(ms = 1500) { clearTimeout(timer); timer = setTimeout(() => sync().catch(() => {}), ms); }

export async function sync() {
  if (!drive.configured()) { setStatus('local', 'Sem Google Drive configurado: dados só neste aparelho'); return; }
  if (!drive.hasToken()) { setStatus(drive.wasConnected() ? 'auth' : 'off', drive.wasConnected() ? 'Toque para reconectar ao Google Drive' : 'Toque para conectar ao Google Drive'); return; }
  if (!navigator.onLine) { setStatus('offline', S.dirty ? 'Sem internet: alterações guardadas no aparelho' : 'Sem internet'); return; }
  if (syncing) return syncing;
  syncing = (async () => {
    setStatus('sync', 'Sincronizando…');
    const name = window.APP_CONFIG.dataFileName;
    try {
      let meta = null;
      if (S.fileId) { try { meta = await drive.getMeta(S.fileId); if (meta.trashed) meta = null; } catch (e) { if (e.code === 'auth') throw e; meta = null; } }
      if (!meta) meta = await drive.findDataFile(name);
      if (!meta) {
        const r = await drive.createJson(name, payload());
        S.fileId = r.id; S.remoteVersion = r.version; S.dirty = false;
      } else {
        S.fileId = meta.id;
        let needUp = S.dirty;
        if (meta.version !== S.remoteVersion) {
          const remote = await drive.downloadJson(meta.id);
          const m = merge(S, remote);
          const differs = JSON.stringify(m.tx) !== JSON.stringify(remote.tx) || JSON.stringify(m.cfg) !== JSON.stringify(remote.cfg);
          S = { ...S, ...m };
          S.remoteVersion = meta.version;
          needUp = needUp || differs;
        }
        if (needUp) {
          const dirtyAt = lastU;
          const r = await drive.updateJson(meta.id, payload());
          S.remoteVersion = r.version;
          if (lastU === dirtyAt) S.dirty = false;
        }
      }
      S.lastSync = new Date().toISOString(); status.last = S.lastSync;
      persist();
      setStatus('ok', '');
      if (S.dirty) schedule(500);
    } catch (e) {
      persist();
      if (e.code === 'auth') setStatus('auth', 'Toque para reconectar ao Google Drive');
      else setStatus('error', e.message || 'Falha ao sincronizar');
      throw e;
    } finally { syncing = null; emit(); }
  })();
  return syncing;
}
export const isDirty = () => S.dirty;
export function forgetRemote() { S.fileId = null; S.remoteVersion = null; S.dirty = true; persist(); }
