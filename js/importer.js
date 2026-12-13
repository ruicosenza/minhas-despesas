// Importação de extratos e faturas: PDF, Excel (XLSX/XLS/ODS), OFX/QFX e CSV/TXT, de qualquer banco.
// Regras (handoff, seção 4): pagamento de fatura e transferências entre contas próprias são "t";
// parcela 02+ no cartão fica na data de fechamento; nunca grava `terc`; nunca altera lançamentos manuais;
// duplicata = mesma data, origem e valor (cria só a diferença entre arquivo e banco).
//
// Todo leitor devolve { card, close, venc, rows: [{ d, amt, desc, q?, fid?, p?, hint? }], rawSign?, sig? }
// com amt negativo = saída. rawSign = o sinal veio "como está" na planilha (faturas costumam ter compras positivas).
import { norm } from './util.js';

const N = s => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
const ymd = (d, m, y) => `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
const addDays = (iso, n) => { const t = new Date(iso + 'T12:00:00Z'); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); };

// ---------- leitura de texto ----------
export function decode(buf) {
  const u8 = new Uint8Array(buf);
  try { return new TextDecoder('utf-8', { fatal: true }).decode(u8); }
  catch (e) { return new TextDecoder('windows-1252').decode(u8); }
}

// ---------- valores e datas em qualquer formato ----------
// "R$ -1.234,56", "1,234.56", "(123,45)", "123,45-", "123,45 D", número do Excel...
export function money(x) {
  if (typeof x === 'number') return x;
  let s = String(x ?? '').trim(); if (!s) return NaN;
  let neg = false;
  if (/^\(.*\)$/.test(s)) { neg = true; s = s.slice(1, -1); }
  s = s.replace(/R\$|BRL|US\$|\s| /gi, '');
  if (/(?:-|D)$/i.test(s)) { neg = !neg; s = s.slice(0, -1); } else if (/C$/i.test(s)) s = s.slice(0, -1);
  if (s.startsWith('-')) { neg = !neg; s = s.slice(1); } else if (s.startsWith('+')) s = s.slice(1);
  if (!/^\d[\d.,]*$/.test(s)) return NaN;
  const lc = Math.max(s.lastIndexOf(','), s.lastIndexOf('.'));
  const dec = lc >= 0 ? s.length - lc - 1 : 0;
  const v = (dec === 1 || dec === 2) ? parseFloat(s.slice(0, lc).replace(/[.,]/g, '') + '.' + s.slice(lc + 1)) : parseFloat(s.replace(/[.,]/g, ''));
  return neg ? -v : v;
}
const MONTHS = { jan: 1, fev: 2, feb: 2, mar: 3, abr: 4, apr: 4, mai: 5, may: 5, jun: 6, jul: 7, ago: 8, aug: 8, set: 9, sep: 9, out: 10, oct: 10, nov: 11, dez: 12, dec: 12 };
const MON_RE = '(jan|fev|feb|mar|abr|apr|mai|may|jun|jul|ago|aug|set|sep|out|oct|nov|dez|dec)[a-zç]*\\.?';
// dd/mm/aaaa, dd-mm-aa, dd.mm.aaaa, aaaa-mm-dd, "10 dez 2026", "10/DEZ", número de série do Excel; sem ano usa refYear.
export function anyDate(x, refYear) {
  if (x instanceof Date && !isNaN(x)) return x.toISOString().slice(0, 10);
  if (typeof x === 'number') { if (x > 20000 && x < 80000) return new Date(Math.round((x - 25569) * 86400000)).toISOString().slice(0, 10); return ''; }
  const s = N(x).trim();
  let m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/.exec(s);
  if (m) return ymd(m[3], m[2], m[1]);
  m = /^(\d{1,2})[/.-](\d{1,2})(?:[/.-](\d{2,4}))?(?!\d)/.exec(s);
  if (m) {
    let d = +m[1], mo = +m[2];
    if (mo > 12 && d <= 12) [d, mo] = [mo, d]; // formato americano
    if (mo < 1 || mo > 12 || d < 1 || d > 31) return '';
    const y = m[3] ? (m[3].length === 2 ? 2000 + +m[3] : +m[3]) : refYear;
    return y ? ymd(d, mo, y) : '';
  }
  m = new RegExp('^(\\d{1,2})(?:\\s+de)?[\\s/.-]*' + MON_RE + '(?:(?:\\s+de)?[\\s/.-]*(\\d{2,4}))?').exec(s);
  if (m) { const y = m[3] ? (m[3].length === 2 ? 2000 + +m[3] : +m[3]) : refYear; return y ? ymd(+m[1], MONTHS[m[2]], y) : ''; }
  return '';
}

// ---------- OFX ----------
function tag(block, name) { const m = new RegExp('<' + name + '>([^<\\r\\n]*)', 'i').exec(block); return m ? m[1].trim() : ''; }
const ofxDate = s => s && s.length >= 8 ? `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}` : '';

export function parseOfx(text) {
  const card = /<CREDITCARDMSGSRSV1>|<CCSTMTRS>/i.test(text);
  const close = card ? ofxDate(tag(text, 'DTEND')) : '';
  const rows = [];
  const re = /<STMTTRN>([\s\S]*?)(?:<\/STMTTRN>|(?=<STMTTRN>)|<\/BANKTRANLIST>)/gi;
  let m;
  while ((m = re.exec(text))) {
    const b = m[1];
    const amt = money(tag(b, 'TRNAMT').replace(/^(-?\d+)\.(\d{3})$/, '$1$2'));
    if (!isFinite(amt) || !amt) continue;
    const memo = tag(b, 'MEMO'), name = tag(b, 'NAME');
    rows.push({ d: ofxDate(tag(b, 'DTPOSTED')), amt, desc: (memo && memo.length > name.length ? memo : name || memo).replace(/\s+/g, ' '), fid: tag(b, 'FITID') });
  }
  let saldo = null;
  const lb = /<LEDGERBAL>([\s\S]*?)(?:<\/LEDGERBAL>|<AVAILBAL>|$)/i.exec(text);
  if (lb && !card) { const v = money(tag(lb[1], 'BALAMT')), d = ofxDate(tag(lb[1], 'DTASOF')); if (isFinite(v) && d) saldo = { v, d }; }
  return { card, close, rows, saldo };
}

// ---------- planilhas (CSV, Excel, Google Planilhas) ----------
function splitCsv(line, sep) {
  const out = []; let cur = '', q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) { if (c === '"') { if (line[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += c; }
    else if (c === '"') q = true; else if (c === sep) { out.push(cur.trim()); cur = ''; } else cur += c;
  }
  out.push(cur.trim()); return out;
}
export function csvGrid(text) {
  const lines = text.replace(/^﻿/, '').split(/\r?\n/).filter(l => l.trim());
  const sample = lines.slice(0, 60);
  let best = ';', bestScore = -1;
  for (const sep of [';', ',', '\t', '|']) {
    const counts = sample.map(l => splitCsv(l, sep).length - 1).filter(c => c > 0).sort((a, b) => a - b);
    const score = counts.length ? counts[Math.floor(counts.length / 2)] * counts.length : 0;
    if (score > bestScore) { best = sep; bestScore = score; }
  }
  return lines.map(l => splitCsv(l, best));
}

const COL = {
  d: /^(data|date|dt\b|dia\b)/,
  s: /descri|histor|lancamento|estabelecimento|memo|title|titulo|detalhe|transac|movimenta|complemento|beneficiario|favorecido/,
  v: /valor|amount|value|montante|quantia|^total$/,
  vBad: /us\$|usd|dolar|cotacao|saldo|original|moeda|limite|taxa/,
  deb: /^(debito|debitos|saida|saidas|valor debito|debit)/,
  cre: /^(credito|creditos|entrada|entradas|valor credito|credit)/,
  q: /nome no cartao|portador|^nome$|^titular$|nome do titular|^cartao$|^usuario/,
  parc: /^parcela|^parcelamento|installment|^prestac/,
  id: /identificador|fitid|^id$|codigo da transacao|autentica/,
  type: /^(tipo|d\/c|natureza|tipo de lancamento|tipo lancamento|c\/d)$/,
};
export const sigOf = (grid, h) => h < 0 ? 'cols:' + Math.max(...grid.slice(0, 20).map(r => r.length)) : grid[h].map(c => N(c).trim()).join('|');
const cellText = c => typeof c === 'number' ? String(c) : String(c ?? '').trim();

function findHeader(grid) {
  for (let i = 0; i < Math.min(grid.length, 60); i++) {
    const h = grid[i].map(c => N(c).trim());
    const hasD = h.some(x => COL.d.test(x)), hasV = h.some(x => (COL.v.test(x) && !COL.vBad.test(x)) || COL.deb.test(x) || COL.cre.test(x));
    if (hasD && hasV) return i;
  }
  return -1;
}
function guessColumns(grid, hdr) {
  const h = hdr >= 0 ? grid[hdr].map(c => N(c).trim()) : [];
  const pick = (re, not = []) => h.findIndex((x, i) => x && re.test(x) && !not.includes(i));
  const L = { hdr, d: -1, s: [], v: -1, deb: -1, cre: -1, q: -1, parc: -1, id: -1, type: -1 };
  if (hdr >= 0) {
    L.d = pick(COL.d);
    const vs = h.map((x, i) => [x, i]).filter(([x, i]) => x && i !== L.d && COL.v.test(x) && !COL.vBad.test(x));
    L.v = (vs.find(([x]) => /r\$|brl|real/.test(x)) || vs[0] || [, -1])[1];
    if (L.v < 0) { L.deb = pick(COL.deb, [L.d]); L.cre = pick(COL.cre, [L.d]); }
    L.q = pick(COL.q, [L.d, L.v]);
    L.parc = pick(COL.parc, [L.d, L.v]);
    L.id = pick(COL.id, [L.d, L.v]);
    L.type = pick(COL.type, [L.d, L.v]);
    const used = [L.d, L.v, L.deb, L.cre, L.q, L.parc, L.id, L.type];
    L.s = h.map((x, i) => i).filter(i => h[i] && !used.includes(i) && COL.s.test(h[i])).slice(0, 2);
  } else {
    // sem cabeçalho: deduz pelo conteúdo
    const body = grid.slice(0, 80), width = Math.max(...body.map(r => r.length));
    const rate = (i, f) => { const vals = body.map(r => r[i]).filter(c => cellText(c)); return vals.length ? vals.filter(f).length / vals.length : 0; };
    const cols = [...Array(width).keys()];
    L.d = cols.find(i => rate(i, c => anyDate(c, 2000)) > 0.6) ?? -1;
    L.v = cols.find(i => i !== L.d && rate(i, c => isFinite(money(c)) && /[.,]\d{2}$|^-?\d+$/.test(cellText(c)) || typeof c === 'number') > 0.6) ?? -1;
    const avg = i => body.reduce((a, r) => a + cellText(r[i]).length, 0);
    const txt = cols.filter(i => i !== L.d && i !== L.v).sort((a, b) => avg(b) - avg(a));
    if (txt.length) L.s = [txt[0]];
  }
  return L;
}

function holderOf(val, titulares) {
  const v = N(val).trim(); if (!v) return '';
  const f = titulares.find(t => { const fn = N(t).split(/\s+/)[0]; return fn && (v === fn || v.startsWith(fn + ' ')); });
  if (f) return f;
  return /^titular$/.test(v) ? titulares[0] || '' : '';
}

// Interpreta uma grade (linhas x colunas) vinda de CSV/Excel. ctx: { titulares, layouts }
export function parseTable(grid, fileName = '', ctx = {}) {
  const titulares = ctx.titulares || [];
  grid = grid.filter(r => r && r.some(c => cellText(c)));
  if (!grid.length) throw Object.assign(new Error('arquivo vazio'), { code: 'empty' });
  const saved = (ctx.layouts || []).find(l => (l.hdr < 0 || grid[l.hdr]) && l.sig === sigOf(grid, l.hdr));
  const hdr = saved ? saved.hdr : findHeader(grid);
  const L = saved ? { deb: -1, cre: -1, q: -1, parc: -1, id: -1, type: -1, ...saved } : guessColumns(grid, hdr);
  const sig = sigOf(grid, L.hdr);
  const fail = msg => { throw Object.assign(new Error(msg), { code: 'map', grid: grid.slice(0, 60), hdr, guess: L, sig }); };
  if (!saved && L.hdr < 0) fail('não achei o cabeçalho desta planilha');
  if (L.d < 0 || (L.v < 0 && L.deb < 0 && L.cre < 0)) fail('não reconheci as colunas desta planilha');

  // datas de vencimento/fechamento no topo da planilha (antes do cabeçalho)
  const top = grid.slice(0, Math.max(0, L.hdr));
  const near = re => {
    for (let i = 0; i < top.length; i++) for (let j = 0; j < top[i].length; j++) if (re.test(N(top[i][j]))) {
      const own = anyDate(String(top[i][j]).replace(/^[^\d]*/, ''));
      const cand = [own, anyDate((top[i + 1] || [])[j]), anyDate(top[i][j + 1]), anyDate(top[i][j + 2])].find(Boolean);
      if (cand) return cand;
    }
    return '';
  };
  const venc = near(/vencimento/), close = near(/fechamento|emissao|corte/);
  const head = (L.hdr >= 0 ? grid[L.hdr].map(c => N(c)) : []).join('|');
  const card = L.card ?? (/fatura|cartao|credit|card/.test(N(fileName)) || L.q >= 0 || L.parc >= 0 || /\btitle\b|estabelecimento|final do cartao/.test(head) || !!venc);
  const refYear = +(venc || close || '').slice(0, 4) || +((/(20\d{2})/.exec(fileName) || [])[1]) || new Date().getFullYear();

  const rows = [];
  for (const r of grid.slice(L.hdr + 1)) {
    const d = anyDate(r[L.d], refYear);
    if (!d) continue;
    let amt;
    if (L.v >= 0) amt = money(r[L.v]);
    else { const db = money(r[L.deb]), cr = money(r[L.cre]); amt = (isFinite(cr) && cr ? Math.abs(cr) : 0) - (isFinite(db) && db ? Math.abs(db) : 0); }
    if (!isFinite(amt) || !amt) continue;
    if (L.type >= 0 && amt > 0) { const t = N(r[L.type]).trim(); if (/^(d|debito|saida|db|-)/.test(t)) amt = -amt; }
    let desc = (L.s.length ? L.s : []).map(i => cellText(r[i])).filter(Boolean).join(' ').replace(/\s+/g, ' ');
    if (!desc || /^(saldo|total|subtotal|s a l d o)\b/.test(N(desc))) continue;
    if (L.parc >= 0) { const pm = /(\d{1,2})\s*(?:\/|de)\s*(\d{1,2})/.exec(N(r[L.parc])); if (pm && +pm[2] > 1) desc += ` ${pm[1].padStart(2, '0')}/${pm[2].padStart(2, '0')}`; }
    const row = { d, amt, desc };
    if (L.q >= 0) row.q = holderOf(r[L.q], titulares);
    if (L.id >= 0 && cellText(r[L.id])) row.fid = cellText(r[L.id]);
    rows.push(row);
  }
  if (!rows.length) fail('nenhum lançamento encontrado nas colunas escolhidas');
  // saldo da conta: coluna "Saldo" na linha mais recente
  let saldo = null;
  const cs = L.hdr >= 0 ? grid[L.hdr].findIndex(c => /^saldo/.test(N(c).trim())) : -1;
  if (!card && cs >= 0) {
    const withBal = grid.slice(L.hdr + 1).map(r => ({ d: anyDate(r[L.d], refYear), v: money(r[cs]) })).filter(x => x.d && isFinite(x.v));
    if (withBal.length) { const asc = withBal[0].d <= withBal[withBal.length - 1].d; const last = asc ? withBal[withBal.length - 1] : withBal[0]; saldo = last; }
  }
  return { card, close, venc, rows, rawSign: L.v >= 0 && L.type < 0, sig, saldo };
}

export const parseCsv = (text, fileName = '', ctx = {}) => parseTable(csvGrid(text), fileName, ctx);

// Excel/ODS com SheetJS (carregado sob demanda, só quando aparece uma planilha).
const XLSX_URL = 'https://cdn.sheetjs.com/xlsx-0.20.3/package/xlsx.mjs';
let xlsxLib = null;
export async function parseXlsx(buf, fileName, ctx = {}, lib) {
  const X = lib || (xlsxLib ||= await import(/* @vite-ignore */ XLSX_URL));
  const wb = X.read(new Uint8Array(buf), { type: 'array' });
  let firstErr = null;
  for (const name of wb.SheetNames) {
    const grid = X.utils.sheet_to_json(wb.Sheets[name], { header: 1, raw: true, defval: '' });
    if (!grid.some(r => r.some(c => cellText(c)))) continue;
    try { return parseTable(grid, fileName + ' ' + name, ctx); } catch (e) { if (!firstErr || (e.code === 'map' && firstErr.code !== 'map')) firstErr = e; }
  }
  throw firstErr || new Error('planilha vazia');
}

// ---------- classificação ----------
const KW = [
  [/supermerc|mercado|atacad|assai|carrefour|pao de acucar|hortifrut|padaria|panific|paes|acougue|quitanda|comper/, 'Mercado'],
  [/ifood|restaur|pizz|lanch|burger|bar |boteco|grill|cafe|galeteria|churrasc|sushi/, 'Restaurante'],
  [/uber|99app|99 |taxi|estacion|combust|posto|petrobras|shell|ipiranga|metro|onibus|pedagio|sem parar|veloe/, 'Transporte'],
  [/drogaria|farmac|raia|drogasil|pacheco|clinica|medic|hospital|laborat|odonto|otica|saude|unimed/, 'Saúde'],
  [/netflix|spotify|prime|google one|youtube|disney|hbo|max |apple\.com|icloud|chatgpt|openai|anthropic|claude|smiles|club/, 'Assinaturas'],
  [/condominio|aluguel|energia|neoenergia|enel|light |cemig|sabesp|caesb|agua|gas |claro s\.?a|internet|net virtua/, 'Moradia'],
  [/vivo|tim |claro|oi /, 'Telefone'],
  [/escola|colegio| col |biangulo|faculd|fundacao getulio|curso|udemy|alura|fgv|livraria|papelaria/, 'Educação'],
  [/wellhub|gympass|academia|smart ?fit/, 'Academia'],
  [/pet|veterin/, 'Pets'],
  [/latam|gol |azul |airbnb|booking|hotel|pousada|decolar|123milhas|viagens/, 'Viagem'],
  [/seguro|azos|porto seguro|tokio/, 'Seguros'],
  [/das |darf|tributo|iptu|ipva|prefeitura|pref mun|receita federal|detran/, 'Impostos'],
  [/iof|tarifa|anuidade|juros|encargo/, 'Tarifas'],
  [/amazon|mercado ?livre|shopee|magalu|americanas|aliexpress|shein|tiktok/, 'Compras'],
  [/renner|riachuelo|c&a|zara|centauro|netshoes|asics|nike|adidas/, 'Vestuário'],
];
// categoria que o próprio banco informa (ex.: linha "supermercado BRASILIA" na fatura do Itaú)
const HINT = [[/^supermerc|^grocer/, 'Mercado'], [/^restaur/, 'Restaurante'], [/^ele[ct]*ronic|^retail|^varejo|^department/, 'Compras'], [/^apparel|^cloth/, 'Vestuário'], [/^(saude|health)/, 'Saúde'], [/^educa/, 'Educação'], [/^transporte/, 'Transporte'], [/^viage|^travel/, 'Viagem'], [/^vestu/, 'Vestuário'], [/^lazer|^entret/, 'Lazer'], [/^casa$|^home/, 'Casa'], [/^beleza/, 'Beleza'], [/^pet/, 'Pets'], [/^servi/, 'Serviços']];

function classify(r, card, ctx) {
  const D = ' ' + norm(r.desc).replace(/([a-z])(?=\d)/g, '$1 ') + ' ';
  const raw = ' ' + N(r.desc) + ' ';
  const own = (ctx.ownNames || []).some(n => n && raw.includes(N(n)));
  const v = Math.round(Math.abs(r.amt) * 100) / 100;
  let t, c;
  if (card) {
    if (r.amt > 0) {
      if (/pagamento|pgto|pag fat|credito de pagamento|pagto/.test(raw)) return null; // pagamento da fatura: já está na conta
      t = 'r'; c = 'Outras receitas';
    } else t = 'd';
  } else if (/fatura|itau black|pag fat|cartao de credito|pagto cartao|pagamento cartao/.test(raw)) { t = 't'; c = 'Pagamento de fatura'; }
  // TED recebida no próprio nome = salário/pró-labore vindo de outra conta; Pix/TED enviado ao próprio nome = entre contas
  else if (own && r.amt > 0 && /\bted\b[^|]*receb|receb[^|]*\bted\b|ted credito|credito ted/.test(raw)) { t = 'r'; c = 'Salário/Empresa'; }
  else if (own) { t = 't'; c = 'Entre contas'; }
  else if (/rendimento|rend pago|juros poup/.test(raw) && r.amt > 0) { t = 'r'; c = 'Rendimentos'; }
  else t = r.amt < 0 ? 'd' : 'r';

  // parcela "02/04" no fim da descrição
  let s = r.desc, n = '', d = r.d;
  const pm = /\s*(?:parc(?:ela)?\.?\s*)?(\d{1,2})\s*\/\s*(\d{1,2})\s*$/i.exec(s);
  if (card && pm && +pm[2] > 1 && +pm[1] <= +pm[2]) {
    n = `parcela ${pm[1].padStart(2, '0')}/${pm[2].padStart(2, '0')}`; s = s.slice(0, pm.index).replace(/[\s\-–:]+$/, '').trim();
    if (+pm[1] > 1 && ctx.close) d = ctx.close; // conta no mês da fatura; a data da compra fica em dc
  }
  s = card ? cardName(s, r.city) : prettify(s);
  if (!c) {
    const k = nameKey(s);
    c = (k && ctx.known.get(t + '|' + k)) || (k.length >= 10 && ctx.known.get(t + '|~' + k.slice(0, 10))) || '';
    if (!c && t === 'd') {
      const kw = KW.find(([re]) => re.test(D) || re.test(raw));
      const h = r.hint && HINT.find(([re]) => re.test(N(r.hint)));
      c = kw ? kw[1] : h ? h[1] : (/\bpix\b/.test(raw) ? 'Pix a pessoas' : 'Outros');
    }
    if (!c && t === 'r') c = /pix|ted|transf/.test(raw) ? 'Pix recebido' : 'Outras receitas';
  }
  const x = { d, s, v, c, t, o: card ? 'cartao' : 'conta', q: r.q || ctx.defaultHolder };
  if (n) x.n = n;
  if (card && r.amt > 0) x.n = 'estorno/crédito';
  if (r.fid) x.fid = r.fid;
  if (r.p) x.p = 1;
  if (card && ctx.venc) x.f = ctx.venc;
  if (card) { // texto como veio na fatura (com a cidade) e data da compra das parcelas
    const o = [String(r.desc || '').trim(), String(r.city || '').trim()].filter(Boolean).join(' · ');
    if (o) x.raw = o.slice(0, 80);
    if (d !== r.d) x.dc = r.d;
  }
  return x;
}
// Chave do estabelecimento para reaproveitar categorias: sem prefixos genéricos ("Boleto", "Pix enviado"...).
const GENERIC = /^(boleto|pix (?:qr|enviado|recebido)|ted (?:recebida|enviada)|debito automatico|compra debito|tributo|seguro|pagamento de|pag)\s+/;
function nameKey(s) {
  let n = N(s).replace(/\([^)]*\)/g, ' ').replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
  for (let i = 0; i < 2; i++) n = n.replace(GENERIC, '');
  return n.replace(/ /g, '');
}
const SMALL = new Set(['de', 'da', 'do', 'das', 'dos', 'e', 'em']);
export function titleCase(s) {
  const up = (s.match(/[A-ZÀ-Ú]/g) || []).length, low = (s.match(/[a-zà-ú]/g) || []).length;
  if (!up || up < low * 2) return s;
  return s.toLowerCase().split(' ').map((w, i) => (i && SMALL.has(w)) ? w : w.replace(/^([("'*]?)([a-zà-ú])/, (m, a, b) => a + b.toUpperCase())).join(' ');
}
function prettify(s) {
  return titleCase(s.replace(/\s+/g, ' ').trim()).replace(/\s+(?:Ltda|S\.?a\.?|Eireli)\.?$/i, '').trim();
}
// Nome de estabelecimento na fatura: tira cidade/país grudados ("ARTE PAOBrasiliaBRA") e o prefixo da maquininha ("MP *").
const CITIES = ['sao paulo', 'rio de janeiro', 'brasilia', 'osasco', 'barueri', 'belo horizonte', 'san francisco', 'goiania', 'contagem', 'brusque',
  'recife', 'guarapari', 'petrolina', 'vila da penha', 'indaiatuba', 'ipatinga', 'curitiba', 'porto alegre', 'salvador', 'fortaleza', 'campinas',
  'niteroi', 'florianopolis', 'manaus', 'belem', 'santos', 'guarulhos', 'sao bernardo do campo', 'santo andre', 'r d janeiro', 'dublin', 'amsterdam',
  'seattle', 'mountain view', 'cupertino', 'luxembourg', 'london', 'new york', 'presidente prudente', 'sao joao de meriti', 'vitoria', 'vila velha', 'serra', 'cariacica'];
const COUNTRY = /(BRA|USA|IRL|GBR|NLD|CAN|PRT|ESP|FRA|DEU|LUX|SGP|CHN|ARG|CHL|MEX|URY)$/;
function cardName(s, city) {
  s = s.replace(/\s+/g, ' ').trim();
  const U = () => N(s).replace(/\s+/g, '');
  const cut = k => { // remove os últimos k caracteres "visíveis" (ignorando espaços)
    let i = s.length; while (k > 0 && i > 0) { i--; if (s[i] !== ' ') k--; } s = s.slice(0, i).trim();
  };
  const cands = [city, ...CITIES].filter(Boolean).map(c => N(c).replace(/\s+/g, ''));
  const trunc = U().length >= 19; // a fatura corta o texto em ~23 caracteres: a cidade pode ter ficado pela metade
  let done = false;
  outer: for (const [ci, c] of cands.entries()) {
    const own = ci === 0 && !!city;
    const tails = [];
    for (let k = c.length + 3; k >= (own && trunc ? 1 : 6); k--) tails.push((c + 'bra').slice(0, k), (c + 'usa').slice(0, k));
    for (let k = c.length - 1; k >= 6; k--) tails.push(c.slice(0, k) + 'bra', c.slice(0, k) + 'usa');
    for (const tail of tails) if (tail.length <= c.length + 3 && U().endsWith(tail) && U().length > tail.length + 2) { cut(tail.length); done = true; break outer; }
  }
  if (!done && COUNTRY.test(s) && /[a-z.\s]BRA$|[a-zA-Z]{3,}(USA|BRA)$/.test(s) && s.length > 8) s = s.slice(0, -3).trim();
  s = s.replace(/^(?:mp|pg|ifd|dl|htm|zp|cp|infpay|stb|ipg|ec|pag|sumup|pp|ebn|ebanx|pagseguro|sq|tp)\s*\*\s*/i, '').replace(/\b\d{2}\.\d{3}\.\d{3}\b\s*/g, '').trim();
  return prettify(s) || 'Compra';
}

// ---------- montagem do lote ----------
// file: {id, name}; parsed: {card, close, venc, rows, rawSign}; existing: lançamentos atuais (com id)
// opts: { card?: boolean, holder?: string } — ajustes feitos pela pessoa na tela de importação
export function buildBatch(file, parsed, existing, cfg, opts = {}) {
  const card = opts.card ?? parsed.card;
  let close = parsed.close || '';
  if (card && !close && parsed.venc) close = addDays(parsed.venc, -7); // sem data de fechamento: 7 dias antes do vencimento
  let rows = parsed.rows;
  if (card && parsed.rawSign) { // planilha de fatura: compras costumam vir positivas
    const pos = rows.filter(r => r.amt > 0).length, neg = rows.length - pos;
    if (pos > neg) rows = rows.map(r => ({ ...r, amt: -r.amt }));
  }
  if (card) { // IOF de compras internacionais: uma linha só, no fechamento (como a fatura mostra no total)
    const iof = rows.filter(r => /^(iof (internacional|compra|transac|s\/ compra)|repasse de iof)/.test(N(r.desc)));
    if (iof.length > 1 || (iof.length && close && iof[0].d !== close)) {
      const sum = Math.round(iof.reduce((a, r) => a + r.amt, 0) * 100) / 100;
      rows = rows.filter(r => !iof.includes(r)).concat([{ d: close || iof.map(r => r.d).sort().pop(), amt: sum, desc: 'IOF compras internacionais', q: iof[0].q }]);
    }
  }
  if (opts.holder) rows = rows.map(r => ({ ...r, q: opts.holder }));

  const known = new Map();
  for (const x of [...existing].sort((a, b) => (a.u || 0) - (b.u || 0))) { const k = nameKey(x.s); if (!k) continue; known.set(x.t + '|' + k, x.c); if (k.length >= 10) known.set(x.t + '|~' + k.slice(0, 10), x.c); }
  const venc = card ? (parsed.venc || (close ? addDays(close, 7) : '')) : '';
  const ctx = { known, close, venc, ownNames: cfg.ownNames || [], defaultHolder: (cfg.titulares || ['Eu'])[0] };
  const items = rows.map(r => classify(r, card, ctx)).filter(Boolean);

  const fids = new Set(existing.filter(x => x.fid).map(x => x.fid));
  const key = x => `${x.d}|${x.o}|${Math.round(x.v * 100)}`;
  const pool = new Map();
  for (const x of existing) { const k = key(x); if (!pool.has(k)) pool.set(k, []); pool.get(k).push(x); }

  const add = [], confirm = [], dup = [], tag = [];
  const take = (x, list, j) => {
    const [m] = list.splice(j, 1);
    if (m.p && !x.p && m.src !== 'manual') confirm.push(m.id);
    else if (m.src !== 'manual') { // já existia: só completa de qual fatura é, o texto original e a data da compra
      const patch = {};
      for (const k of ['f', 'raw', 'dc']) if (x[k] && !m[k]) patch[k] = x[k];
      if (Object.keys(patch).length) tag.push([m.id, patch]);
    }
    dup.push(x);
  };
  // 1ª passada: mesma data exata; 2ª (só cartão): até 2 dias de diferença, mesmo valor e titular
  // (a planilha às vezes traz a data da compra e o PDF a data do lançamento)
  const left = [];
  items.forEach((x, i) => {
    if (x.fid && fids.has(x.fid)) { dup.push(x); return; }
    const list = pool.get(key(x));
    if (list && list.length) { const j = list.findIndex(y => y.p); take(x, list, j >= 0 ? j : 0); return; }
    left.push([x, i]);
  });
  const dayDiff = (a, b) => Math.abs(Date.parse(a) - Date.parse(b)) / 864e5;
  for (const [x, i] of left) {
    let hit = null;
    if (x.o === 'cartao') for (const dd of [1, 2]) {
      for (const k of [-dd, dd]) {
        const list = pool.get(`${addDays(x.d, k)}|${x.o}|${Math.round(x.v * 100)}`);
        const j = list ? list.findIndex(y => y.t === x.t && (!y.q || !x.q || y.q === x.q) && dayDiff(y.d, x.d) <= 2) : -1;
        if (j >= 0) { hit = [list, j]; break; }
      }
      if (hit) break;
    }
    if (hit) take(x, ...hit); else add.push([`d-${file.id}-${i + 1}`, { ...x, src: file.name }]);
  }
  const sum = items.filter(x => x.t === 'd').reduce((a, x) => a + x.v, 0) - (card ? items.filter(x => x.t === 'r').reduce((a, x) => a + x.v, 0) : 0);
  return { add, confirm, dup, tag, venc, total: items.length, card, sum: Math.round(sum * 100) / 100, saldo: card ? null : (parsed.saldo || null) };
}

// ---------- tipos de arquivo ----------
const SHEET_MIME = /spreadsheetml|ms-excel|opendocument\.spreadsheet/;
export const isPdf = f => /\.pdf$/i.test(f.name) || f.mimeType === 'application/pdf';
export const isSheet = f => /\.(xlsx|xlsm|xls|ods)$/i.test(f.name) || SHEET_MIME.test(f.mimeType || '');
export const isGoogleSheet = f => f.mimeType === 'application/vnd.google-apps.spreadsheet';
export const supported = f => isPdf(f) || isSheet(f) || isGoogleSheet(f) || /\.(ofx|qfx|csv|txt|tsv)$/i.test(f.name) || /text\/(csv|plain)|x-ofx/.test(f.mimeType || '');
export const ACCEPT = '.pdf,.xlsx,.xls,.xlsm,.ods,.ofx,.qfx,.csv,.tsv,.txt';

export function parseFile(name, text, ctx = {}) {
  if (/\.(ofx|qfx)$/i.test(name) || /<OFX>|OFXHEADER/i.test(text)) return parseOfx(text);
  return parseCsv(text, name, ctx);
}

// ---------- PDF ----------
// O texto é extraído no próprio navegador com pdf.js (carregado sob demanda); nada é enviado para fora.
const PDFJS = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/build/';
let pdfjs = null;
async function loadPdfJs() {
  if (!pdfjs) { pdfjs = await import(/* @vite-ignore */ PDFJS + 'pdf.min.mjs'); pdfjs.GlobalWorkerOptions.workerSrc = PDFJS + 'pdf.worker.min.mjs'; }
  return pdfjs;
}

export async function pdfLines(buf, password) {
  const lib = await loadPdfJs();
  let doc;
  try { doc = await lib.getDocument({ data: new Uint8Array(buf), password }).promise; }
  catch (e) {
    if (e && e.name === 'PasswordException') { const err = new Error(password ? 'senha do PDF incorreta' : 'PDF protegido por senha'); err.code = 'pdf-password'; throw err; }
    throw e;
  }
  return linesFromDoc(doc);
}
const joinItems = items => {
  let line = '', end = null;
  for (const it of items) { if (end !== null) line += (it.x - end > 12 ? ' | ' : (it.x - end > 1 ? ' ' : '')); line += it.s; end = it.x + it.w; }
  return line.replace(/\s+/g, ' ').trim();
};
// Linhas do PDF: itens agrupados pela altura (y) e ordenados por x; colunas distantes viram " | ".
export async function linesFromDoc(doc) {
  const out = [];
  for (let p = 1; p <= doc.numPages; p++) {
    const page = await doc.getPage(p);
    const tc = await page.getTextContent();
    const rows = [];
    for (const it of tc.items) {
      if (!it.str || !it.str.trim()) continue;
      const x = it.transform[4], y = it.transform[5], w = it.width || 0;
      let r = rows.find(r => Math.abs(r.y - y) < 2.5);
      if (!r) { r = { y, items: [] }; rows.push(r); }
      r.items.push({ x, w, s: it.str });
    }
    rows.sort((a, b) => b.y - a.y);
    for (const r of rows) {
      r.items.sort((a, b) => a.x - b.x);
      out.push({ p, x: r.items[0].x, y: r.y, t: joinItems(r.items), items: r.items });
    }
  }
  return out;
}
// Faturas em duas colunas (Itaú e outros): lê a coluna da esquerda inteira e depois a da direita, página a página.
function splitColumns(lines) {
  if (!lines.length || !lines[0].items) return lines;
  const out = [];
  const pages = [...new Set(lines.map(l => l.p))];
  for (const p of pages) {
    const pl = lines.filter(l => l.p === p);
    const xs = pl.flatMap(l => l.items.filter(it => /^\d{2}\/\d{2}(\/\d{2,4})?(\s|$)/.test(it.s.trim())).map(it => it.x));
    const min = Math.min(...xs), right = xs.filter(x => x > min + 150);
    if (xs.length < 4 || right.length < 2) { out.push(...pl); continue; }
    const cut = Math.min(...right) - 6;
    for (const side of [0, 1]) for (const l of pl) {
      const its = l.items.filter(it => side ? it.x >= cut : it.x < cut);
      if (its.length) out.push({ p, x: its[0].x, y: l.y, col: side, t: joinItems(its), items: its });
    }
  }
  return out;
}

const MONEY = /(-\s?)?(?:R\$\s?)?(-\s?)?(\d{1,3}(?:\.\d{3})*,\d{2})(\s?-|\s?D\b)?/;
const moneyAll = s => [...s.matchAll(new RegExp(MONEY.source, 'g'))];
const toNum = m => { const v = parseFloat(m[3].replace(/\./g, '').replace(',', '.')); return (m[1] || m[2] || m[4]) ? -v : v; };
const MON_TXT = new RegExp('(^|\\| )(\\d{1,2})\\s+' + MON_RE + '(?:\\s+(\\d{4}))?(?=\\s)', 'gi');

// Nomes do extrato da conta mais legíveis.
const TIDY = [
  [/^(?:rendimentos|entrada) rend pago aplic aut(?: apr| mais)?$/i, 'Rendimento aplicação automática'],
  [/\s+code\b/gi, ''],                       // "PIX QR / CODE" quebrado em duas linhas
  [/\b\d{2}\.\d{3}\.\d{3}\s*/g, ''],         // CNPJ abreviado antes do nome
  [/^pagamento de boleto\s+/i, 'Boleto '],
  [/^pagamento de pix qr\s*/i, 'Pix QR '],
  [/^pagamento de seguro\s+(?:seguro\s+)?/i, 'Seguro '],
  [/^d[ée]bito autom[áa]tico (?:da |de |do )?/i, 'Débito automático '],
  [/^sa[íi]da pagamento tributo\s+/i, 'Tributo '],
  [/^compra d[ée]bito\s+/i, 'Compra débito '],
  [/^pix enviado\s+/i, 'Pix enviado '],
  [/^pix recebido\s+/i, 'Pix recebido '],
  [/^ted recebida\s+/i, 'TED recebida '],
  [/\s+(?:ltda|me|eireli)\.?$/i, ''],
  [/\s+\d{1,6}(?:-\d+)?$/, ''],              // códigos no fim ("CLARO S.A. 55942", "CELULAR 1")
];
const tidy = s => { s = titleCase(s.replace(/\s+/g, ' ').trim()); for (const [re, to] of TIDY) s = s.replace(re, to); s = s.replace(/\s+ltda\.?$/i, '').trim(); return s || 'Pix QR'; };

// Interpreta as linhas. Fatura: compras positivas, seções por titular. Extrato: valores com sinal.
export function parsePdfLines(lines, fileName = '', titulares = []) {
  const text = lines.map(l => l.t).join('\n');
  const nt = N(text);
  const extrato = /extrato conta corrente|extrato de conta|extrato da conta|saldo \(r\$\)|saldo do dia|saldo anterior/.test(nt);
  const card = !extrato && (/fatura|cartao|vencimento/.test(N(fileName)) || (/vencimento/.test(nt) && /limite/.test(nt)));
  if (card) lines = splitColumns(lines);

  const years = [...text.matchAll(/\b\d{2}\/\d{2}\/(\d{4})\b/g)].map(m => +m[1]);
  const refY = years.length ? Math.max(...years) : new Date().getFullYear();
  let venc = '', close = '';
  if (card) {
    const mv = /vencimento[^\d]{0,30}(\d{2})\/(\d{2})\/(\d{4})/i.exec(text); if (mv) venc = ymd(mv[1], mv[2], mv[3]);
    const mc = /emiss[aã]o[^\d]{0,20}(\d{2})\/(\d{2})\/(\d{4})/i.exec(text) || /(?<!pr[oó]x\.?\s{0,3}|pr[oó]ximo\s{0,3})fechamento[^\d]{0,20}(\d{2})\/(\d{2})\/(\d{4})/i.exec(text);
    if (mc) close = ymd(mc[1], mc[2], mc[3]);
    if (!close && venc) close = addDays(venc, -7);
  }
  const refM = venc ? +venc.slice(5, 7) : 12;
  const yearFor = m => (card && venc && m > refM) ? +venc.slice(0, 4) - 1 : (venc ? +venc.slice(0, 4) : refY);

  const firstNames = titulares.map(t => [t, N(t).split(/\s+/)[0]]);
  let holder = titulares[0] || '';
  let section = '';
  let last = null; // último lançamento lido, para juntar descrições quebradas em várias linhas
  let daySaldo = null;
  const rows = [];
  const skip = /^(total|subtotal|saldo|limite|pagamento minimo|encargos|juros|iof de financ|cet|valor total|lancamentos atuais|lancamentos anteriores)/;
  for (const L of lines) {
    const raw = L.t.replace(MON_TXT, (m, a, d, mo, y) => `${a}${d.padStart(2, '0')}/${String(MONTHS[N(mo).slice(0, 3)]).padStart(2, '0')}${y ? '/' + y : ''}`);
    const n = N(raw);
    if (card) {
      // titular: "MARIA S SOUZA", "JOAO P LIMA (final 1234)"...
      const nameLine = n.replace(/\(?final\s*\d{4}\)?|[-–|]/g, ' ').trim();
      if (/^[a-z]+( [a-z]+){0,5}$/.test(nameLine) && nameLine.split(' ').length >= 2 || /final\s*\d{4}/.test(n)) {
        const f = firstNames.find(([, fn]) => fn && (nameLine.startsWith(fn + ' ') || nameLine === fn));
        if (f) { holder = f[0]; last = null; continue; }
      }
      if (/^(compras parceladas.*proximas faturas|proximas faturas|lancamentos futuros|compras parceladas - proximas)/.test(n)) { section = 'futuro'; continue; }
      if (/^lancamentos:? compras|^compras e saques|^lancamentos nacionais|^lancamentos internacionais|^lancamentos no cartao/.test(n)) { section = ''; last = null; continue; }
      const iof = /^repasse de iof.*?(\d{1,3}(?:\.\d{3})*,\d{2})/.exec(n);
      if (iof && section !== 'futuro') { rows.push({ d: close, amt: -money(iof[1]), desc: 'IOF compras internacionais', q: holder }); last = null; continue; }
    } else {
      if (/^lancamentos futuros|^saidas futuras|^entradas futuras/.test(n)) { section = 'previsto'; last = null; continue; }
      if (/^lancamentos$/.test(n)) { section = ''; last = null; continue; }
    }
    if (/^data \| (lancamentos|estabelecimento)|^data estabelecimento|^posicao consolidada|^limites$|^aviso$/.test(n)) { last = null; if (/posicao consolidada/.test(n)) section = 'fim'; continue; }
    if (section === 'futuro' || section === 'fim') continue;
    // um registro novo começa numa coluna que abre com data (assim "LATAM 02/04" não vira data)
    const parts = [];
    for (const tok of raw.split(' | ').flatMap(t => t.split(/(?<=\d,\d{2}-?)\s+(?=\d{2}\/\d{2}(?:\/\d{2,4})?(?:\s|$))/))) {
      if (/^\d{2}\/\d{2}(?:\/\d{2,4})?(\s|$)/.test(tok.trim()) || !parts.length) parts.push(tok); else parts[parts.length - 1] += ' ' + tok;
    }
    let got = false;
    for (const part of parts) {
      const m = /^(\d{2})\/(\d{2})(?:\/(\d{2,4}))?\s+(.+)$/.exec(part.trim());
      if (!m) continue;
      const vals = moneyAll(m[4]);
      if (!vals.length) continue;
      const vm = vals[vals.length > 1 && card ? vals.length - 1 : 0]; // fatura internacional: o último valor é o em R$
      let desc = m[4].slice(0, vals[0].index).replace(/\s*\|\s*/g, ' ').trim();
      if (!desc && !card && vals.length === 1 && section !== 'previsto') { // linha só com o saldo do dia
        const y0 = m[3] ? (m[3].length === 2 ? 2000 + +m[3] : +m[3]) : yearFor(+m[2]); const dd = ymd(m[1], m[2], y0);
        if (!daySaldo || dd > daySaldo.d) daySaldo = { d: dd, v: toNum(vm) };
      }
      if (!desc || skip.test(N(desc))) { last = null; continue; }
      const y = m[3] ? (m[3].length === 2 ? 2000 + +m[3] : +m[3]) : yearFor(+m[2]);
      let amt = toNum(vm);
      if (card) amt = -amt; // fatura: compra positiva no PDF -> débito
      last = { d: ymd(m[1], m[2], y), amt, desc, q: card ? holder : '', p: section === 'previsto' ? 1 : 0, page: L.p, col: L.col };
      rows.push(last); got = true;
    }
    if (got) continue;
    const plain = !moneyAll(raw).length && !/^\d{2}\/\d{2}/.test(raw);
    if (last && plain && last.page === L.p && last.col === L.col) {
      // linha de continuação: no extrato, resto da descrição; na fatura, "categoria CIDADE"
      if (!card && L.x >= 95) last.desc += ' ' + raw.replace(/\s*\|\s*/g, ' ');
      else if (card && !last.city) { const w = raw.replace(/\s*\|\s*/g, ' ').split(' '); last.hint = w[0]; last.city = w.slice(1).join(' '); }
      else last = null;
    } else last = null;
  }
  if (!card) for (const r of rows) r.desc = tidy(r.desc);
  for (const r of rows) { delete r.page; delete r.col; }
  // saldo da conta: "Saldo em conta R$ ..." do cabeçalho (com a data de emissão) ou o saldo do dia mais recente
  let saldo = null;
  if (!card) {
    const hs = /saldo (?:em conta|disponivel|atual)[^\d\n-]{0,12}(-?\s?(?:r\$\s?)?-?\s?\d{1,3}(?:\.\d{3})*,\d{2})/.exec(nt);
    const em = /(?:emitido em|emissao|gerado em|data de emissao)[^\d]{0,12}(\d{2})\/(\d{2})\/(\d{4})/.exec(nt);
    if (hs && em) saldo = { v: money(hs[1].replace(/r\$/, '')), d: ymd(em[1], em[2], em[3]) };
    else if (daySaldo) saldo = daySaldo;
  }
  return { card, close, venc, rows, saldo };
}

export async function parsePdf(buf, fileName, titulares, password) {
  const lines = await pdfLines(buf, password);
  if (!lines.length) throw new Error('PDF sem texto (talvez seja imagem escaneada)');
  const r = parsePdfLines(lines, fileName, titulares);
  r.sig = 'pdf:' + (r.card ? 'cartao' : 'conta') + ':' + N(fileName).replace(/[\d_\-. ]+/g, ' ').trim();
  return r;
}
