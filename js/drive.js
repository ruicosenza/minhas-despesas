// Acesso ao Google Drive pelo navegador (Google Identity Services + Drive API v3).
// drive.file: criar e atualizar o arquivo de dados do app.
// drive.readonly: ler os extratos da pasta de importação (arquivos que o app não criou).
const SCOPES = 'https://www.googleapis.com/auth/drive.file https://www.googleapis.com/auth/drive.readonly';
const API = 'https://www.googleapis.com/drive/v3';
const UP = 'https://www.googleapis.com/upload/drive/v3';
const TK = 'desp.gtoken';

let tokenClient = null, token = null, pending = null;

export const configured = () => !!(window.APP_CONFIG && window.APP_CONFIG.googleClientId);

function loadToken() {
  try { const t = JSON.parse(localStorage.getItem(TK)); if (t && t.exp > Date.now() + 60000) token = t; } catch (e) {}
}
loadToken();

export const hasToken = () => !!token && token.exp > Date.now() + 60000;
export const wasConnected = () => localStorage.getItem('desp.gconnected') === '1';

function waitGis() {
  return new Promise((res, rej) => {
    const t0 = Date.now();
    (function poll() {
      if (window.google && google.accounts && google.accounts.oauth2) return res();
      if (Date.now() - t0 > 10000) return rej(new Error('Não foi possível carregar o login do Google'));
      setTimeout(poll, 100);
    })();
  });
}

// Pede um token. interactive=true mostra a tela de consentimento; precisa vir de um toque do usuário.
export async function signIn(interactive = true) {
  if (!configured()) throw new Error('Client ID do Google não configurado (config.js)');
  await waitGis();
  if (!tokenClient) {
    tokenClient = google.accounts.oauth2.initTokenClient({
      client_id: window.APP_CONFIG.googleClientId,
      scope: SCOPES,
      callback: r => {
        const p = pending; pending = null;
        if (!p) return;
        if (r.error) return p.rej(new Error(r.error_description || r.error));
        if (!google.accounts.oauth2.hasGrantedAllScopes(r, ...SCOPES.split(' '))) return p.rej(new Error('Permita o acesso ao Drive para sincronizar'));
        token = { v: r.access_token, exp: Date.now() + (r.expires_in - 60) * 1000 };
        localStorage.setItem(TK, JSON.stringify(token));
        localStorage.setItem('desp.gconnected', '1');
        p.res(token);
      },
      error_callback: e => { const p = pending; pending = null; if (p) p.rej(new Error(e && e.type === 'popup_closed' ? 'Login cancelado' : 'Falha no login do Google')); }
    });
  }
  return new Promise((res, rej) => {
    pending = { res, rej };
    tokenClient.requestAccessToken({ prompt: interactive && !wasConnected() ? 'consent' : '' });
  });
}

export function signOut() {
  if (token && window.google && google.accounts) google.accounts.oauth2.revoke(token.v, () => {});
  token = null;
  localStorage.removeItem(TK);
  localStorage.removeItem('desp.gconnected');
}

async function req(url, opt = {}, raw = false) {
  if (!hasToken()) { const e = new Error('Sessão do Google expirou'); e.code = 'auth'; throw e; }
  const r = await fetch(url, { ...opt, headers: { ...(opt.headers || {}), Authorization: 'Bearer ' + token.v } });
  if (r.status === 401) { token = null; localStorage.removeItem(TK); const e = new Error('Sessão do Google expirou'); e.code = 'auth'; throw e; }
  if (!r.ok) { let m = r.status + ''; try { m = (await r.json()).error.message; } catch (e) {} throw new Error('Drive: ' + m); }
  return raw ? r : r.json();
}

const q = s => encodeURIComponent(s);
const esc = s => String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'");

// ----- arquivo de dados -----
export async function findDataFile(name) {
  const query = `name='${esc(name)}' and trashed=false and appProperties has { key='app' and value='minhas-despesas' }`;
  const r = await req(`${API}/files?q=${q(query)}&spaces=drive&fields=files(id,name,version,modifiedTime)&orderBy=modifiedTime desc`);
  return r.files[0] || null;
}
export async function getMeta(id) { return req(`${API}/files/${id}?fields=id,name,version,modifiedTime,trashed`); }
export async function downloadJson(id) { return (await req(`${API}/files/${id}?alt=media`, {}, true)).json(); }

export async function createJson(name, data) {
  const meta = { name, mimeType: 'application/json', appProperties: { app: 'minhas-despesas' } };
  const b = 'despb' + Math.random().toString(36).slice(2);
  const body = `--${b}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n--${b}\r\nContent-Type: application/json\r\n\r\n${JSON.stringify(data)}\r\n--${b}--`;
  return req(`${UP}/files?uploadType=multipart&fields=id,version,modifiedTime`, { method: 'POST', headers: { 'Content-Type': 'multipart/related; boundary=' + b }, body });
}
export async function updateJson(id, data) {
  return req(`${UP}/files/${id}?uploadType=media&fields=id,version,modifiedTime`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
}

// ----- pasta de importação -----
export async function findFolder(name) {
  const query = `name='${esc(name)}' and mimeType='application/vnd.google-apps.folder' and trashed=false`;
  const r = await req(`${API}/files?q=${q(query)}&fields=files(id,name)&includeItemsFromAllDrives=true&supportsAllDrives=true&corpora=allDrives`);
  return r.files[0] || null;
}
export async function createFolder(name) {
  return req(`${API}/files?fields=id,name`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, mimeType: 'application/vnd.google-apps.folder' }) });
}
export async function listFolder(id) {
  const out = []; let page = '';
  do {
    const r = await req(`${API}/files?q=${q(`'${id}' in parents and trashed=false`)}&fields=nextPageToken,files(id,name,mimeType,modifiedTime,size)&pageSize=200&includeItemsFromAllDrives=true&supportsAllDrives=true${page ? '&pageToken=' + page : ''}`);
    out.push(...r.files); page = r.nextPageToken || '';
  } while (page);
  return out;
}
export async function downloadBytes(id) { return (await req(`${API}/files/${id}?alt=media&supportsAllDrives=true`, {}, true)).arrayBuffer(); }
export async function exportCsv(id) { return (await req(`${API}/files/${id}/export?mimeType=text%2Fcsv`, {}, true)).text(); }
