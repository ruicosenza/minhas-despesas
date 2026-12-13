export const $ = id => document.getElementById(id);
export const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export const brl = v => (+v || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
export const pad = n => String(n).padStart(2, '0');
export const today = () => { const n = new Date(); return `${n.getFullYear()}-${pad(n.getMonth() + 1)}-${pad(n.getDate())}`; };
export const dmy = d => `${d.slice(8, 10)}/${d.slice(5, 7)}`;
const MES = ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez'];
export const mLabel = m => `${MES[+m.slice(5, 7) - 1]} ${m.slice(0, 4)}`;
export const shiftM = (m, k) => { let y = +m.slice(0, 4), n = +m.slice(5, 7) - 1 + k; y += Math.floor(n / 12); n = ((n % 12) + 12) % 12; return `${y}-${pad(n + 1)}`; };
export const daysIn = m => new Date(+m.slice(0, 4), +m.slice(5, 7), 0).getDate();
export const parseV = s => { s = String(s).trim().replace(/[R$\s]/g, ''); if (s.includes(',')) s = s.replace(/\./g, '').replace(',', '.'); const v = parseFloat(s); return isFinite(v) ? Math.round(v * 100) / 100 : NaN; };
export const norm = t => String(t || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\([^)]*\)/g, '').replace(/[^a-z0-9]/g, '');
export const parc = n => { const m = /(\d{1,2})\/(\d{1,2})/.exec(n || ''); return m ? { x: +m[1], y: +m[2] } : null; };
export const sum = a => a.reduce((s, x) => s + x.v, 0);
export const local = {
  get(k, d) { try { return JSON.parse(localStorage.getItem('desp.' + k)) ?? d; } catch (e) { return d; } },
  set(k, v) { try { localStorage.setItem('desp.' + k, JSON.stringify(v)); } catch (e) {} }
};
