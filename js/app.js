import { $, esc, brl, pad, today, dmy, mLabel, shiftM, daysIn, parseV, norm, parc, sum, local } from './util.js';
import * as store from './store.js';
import * as drive from './drive.js';
import * as imp from './importer.js';

const CATS = { d: ['Mercado', 'Restaurante', 'Transporte', 'Carro', 'Moradia', 'Telefone', 'Educação', 'Saúde', 'Academia', 'Beleza', 'Pets', 'Vestuário', 'Casa', 'Compras', 'Assinaturas', 'Serviços', 'Viagem', 'Lazer', 'Seguros', 'Impostos', 'Pix a pessoas', 'Tarifas', 'Cartão (sem detalhe)', 'Outros'], r: ['Salário/Empresa', 'Pix recebido', 'Reembolso de terceiro', 'Rendimentos', 'Outras receitas'], t: ['Pagamento de fatura', 'Entre contas'] };
const ORIG = { conta: 'Conta', cartao: 'Cartão', dinheiro: 'Dinheiro', outro: 'Outro' };
const TIPOS = [['d', 'Despesa'], ['r', 'Receita'], ['t', 'Transferência']];
const RB = 'Reembolso de terceiro';
const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

let TX = [], CFG = {}, TODAY = today();
let M = local.get('m', TODAY.slice(0, 7));
let TAB = local.get('tab', 'resumo');
let F = { q: '', kind: '', c: '', o: '', w: '', ter: '', day: '', tr: false, fat: local.get('fat', true) };
let SEL = null, showN = 150;
const shiftD = (iso, n) => { const t = new Date(iso + 'T12:00:00Z'); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); };
// Mês da fatura de um lançamento do cartão: o gravado na importação (f) ou, sem ele, pelo dia de fechamento.
function fatMonth(x) {
  if (x.f) return x.f.slice(0, 7);
  const v = (CFG.fatura || {}).venc, cd = v ? +shiftD(v, -7).slice(8) : 8;
  return +x.d.slice(8) <= cd ? x.d.slice(0, 7) : shiftM(x.d.slice(0, 7), 1);
}
// Mês a que um lançamento pertence: salário que entra no fim do mês (dia 20 em diante) é do mês seguinte.
const SAL = 'Salário/Empresa';
function compM(x) {
  const m = x.d.slice(0, 7);
  return x.t === 'r' && x.c === SAL && CFG.salNext !== false && +x.d.slice(8) >= 20 ? shiftM(m, 1) : m;
}
const WHO = () => (CFG.titulares && CFG.titulares.length ? CFG.titulares : ['Eu']);

// ---------- regras de dono (parcelas) ----------
const sameName = (a, b) => { a = norm(a); b = norm(b); return !!a && !!b && (a === b || a.startsWith(b) || b.startsWith(a)); };
const samePurchase = (r, s, q, y, v) => sameName(r.s, s) && (!q || !r.q || r.q === q) && r.tot === y && Math.abs(r.v - v) <= 0.05;
function ruleFor(x) { if (x.t !== 'd') return null; const p = parc(x.n); if (!p) return null; return (CFG.regras || []).find(r => samePurchase(r, x.s, x.q, p.y, x.v) && p.x >= r.de && p.x <= r.ate) || null; }
// Dependentes (titulares dos cartões depois do primeiro) pagam a própria parte: as compras no cartão deles são deles,
// e o Pix que eles mandam (categoria "Pix recebido") abate o que devem. Tudo calculado na hora; nada é gravado.
const nrm = t => String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
const DEPS = () => WHO().slice(1);
function depOfCard(x) { return x.o === 'cartao' && x.t === 'd' && x.q && DEPS().includes(x.q) ? x.q : ''; }
function depOfPix(x) {
  if (x.t !== 'r' || x.o === 'cartao' || x.c !== 'Pix recebido') return '';
  const n = nrm(x.s); if (!/\b(pix|ted|transf)/.test(n)) return '';
  return DEPS().find(d => { const fn = nrm(d).split(/\s+/)[0]; return fn && new RegExp('\\b' + fn + '\\b').test(n); }) || '';
}
function effT() {
  for (const x of TX) {
    x._dep = false; x._rb = false;
    if (has(x, 'terc')) { x._t = x.terc || ''; x._r = null; continue; }
    const r = ruleFor(x); x._t = r ? r.terc : ''; x._r = r;
    if (r) continue;
    const dc = depOfCard(x); if (dc) { x._t = dc; x._dep = true; continue; }
    const dp = depOfPix(x); if (dp) { x._t = dp; x._dep = true; x._rb = true; }
  }
}
// Fatura de um mês (vencimento) e seu fechamento: pelo que veio nas importações (f) ou ~7 dias antes do vencimento.
function vencOf(V) {
  const f = TX.find(x => x.f && x.f.startsWith(V)); if (f) return f.f;
  const v = (CFG.fatura || {}).venc; if (v && v.startsWith(V)) return v;
  const day = v ? v.slice(8) : '15'; return V + '-' + day;
}
const closeOf = V => shiftD(vencOf(V), -7);
// Um pagamento (Pix) paga a próxima fatura que ainda vai ser debitada (vencimento no mesmo dia ou depois).
function periodOf(d) { const m = d.slice(0, 7); return d <= vencOf(m) ? m : shiftM(m, 1); }
const isMine = x => x.t === 'd' && !x._t;
const isTer = x => x.t === 'd' && !!x._t;
const isRb = x => x.t === 'r' && (x.c === RB || x._rb);
const isInc = x => x.t === 'r' && !isRb(x);

function people() {
  const s = new Map();
  const get = n => s.get(n) || { n, g: 0, r: 0, f: 0, fn: 0, rules: [] };
  for (const r of CFG.regras || []) {
    if (!r.terc) continue; const o = get(r.terc);
    let seen = r.de - 1;
    for (const x of TX) { const p = parc(x.n); if (p && x.t === 'd' && samePurchase(r, x.s, x.q, p.y, x.v)) seen = Math.max(seen, p.x); }
    const left = Math.max(0, r.ate - seen); o.f += left * r.v; o.fn += left; o.rules.push(r); s.set(r.terc, o);
  }
  const deps = DEPS();
  for (const x of TX) if (x._t) {
    const k = x._t.trim(); const o = get(k);
    if (deps.includes(k)) { // dependente: acerto fatura a fatura
      o.dep = true; o.fm ||= new Map();
      const V = x.o === 'cartao' && x.t === 'd' ? fatMonth(x) : periodOf(x.d);
      const e = o.fm.get(V) || { V, g: 0, r: 0 };
      if (isTer(x) && !x.p) e.g += x.v;
      if (isRb(x)) e.r += x.v;
      o.fm.set(V, e);
    } else {
      if (isTer(x) && !x.p) o.g += x.v;
      if (isRb(x)) o.r += x.v;
    }
    s.set(k, o);
  }
  // Só faturas com compras dela (as anteriores não têm detalhe); o saldo conta só as já fechadas.
  for (const o of s.values()) if (o.fm) {
    o.fats = [...o.fm.values()].filter(e => e.g > 0.005).sort((a, b) => a.V < b.V ? 1 : -1)
      .map(e => ({ ...e, venc: vencOf(e.V), close: closeOf(e.V), open: closeOf(e.V) > TODAY }));
    for (const e of o.fats) if (!e.open) { o.g += e.g; o.r += e.r; }
  }
  return [...s.values()].sort((a, b) => (b.g - b.r) - (a.g - a.r));
}

// ---------- render ----------
function refresh() { TX = store.txList(); CFG = store.cfg(); render(); }
function render() {
  TODAY = today();
  effT();
  const byFat = TAB === 'lanc' && F.o === 'cartao' && F.fat;
  $('mLbl').textContent = TAB === 'lanc' && F.ter ? 'todos os meses' : (byFat ? 'fatura ' : '') + mLabel(M);
  const mt = byFat ? TX.filter(x => x.o === 'cartao' && fatMonth(x) === M) : TX.filter(x => compM(x) === M);
  const real = mt.filter(x => !x.p);
  renderKpis(mt, real);
  if (TAB === 'resumo') { renderConta(); renderDays(real); renderCards(real); renderCats(real); }
  if (TAB === 'lanc') renderList(F.ter ? TX : mt);
  if (TAB === 'pessoas') renderPeople();
  if (TAB === 'comp') renderNext();
  $('pl').innerHTML = people().map(p => `<option value="${esc(p.n)}">`).join('');
  syncLine();
  local.set('m', M);
}

// ---------- conta corrente: saldo de hoje e o que sobra depois da fatura ----------
// Saldo do último extrato (ou informado à mão) + lançamentos da conta depois dele − débitos previstos até o fim do mês.
const tSign = x => x.t === 'r' ? 1 : x.t === 'd' ? -1 : (x.c !== 'Pagamento de fatura' && /receb|entrada|credito/.test(nrm(x.s)) ? 1 : -1);
function contaInfo() {
  const sd = CFG.saldo; if (!sd) return null;
  const after = TX.filter(x => x.o === 'conta' && !x.p && x.d > sd.d);
  const bal = sd.v + after.reduce((a, x) => a + tSign(x) * x.v, 0);
  const end = TODAY.slice(0, 7) + '-' + pad(daysIn(TODAY.slice(0, 7)));
  const prev = TX.filter(x => x.o === 'conta' && x.p && x.d > sd.d && x.d <= end);
  const fatL = prev.filter(x => x.c === 'Pagamento de fatura'), outL = prev.filter(x => x.c !== 'Pagamento de fatura');
  let fat = sum(fatL), fatVenc = fatL.map(x => x.d).sort()[0] || '';
  const f = CFG.fatura;
  if (!fatL.length && f && f.valor && f.venc > sd.d && f.venc >= TODAY && f.venc <= end) { fat = f.valor; fatVenc = f.venc; }
  const outros = outL.reduce((a, x) => a - tSign(x) * x.v, 0); // positivo = sai
  const aRec = people().reduce((a, p) => a + Math.max(0, p.g - p.r), 0);
  const sobra = bal - fat - outros;
  return { sd, bal, after: after.length, fat, fatVenc, outros, outN: outL.length, end, aRec, sobra, sobra2: sobra + aRec };
}
function renderConta() {
  const el = $('conta');
  if (M !== TODAY.slice(0, 7)) { el.innerHTML = ''; return; }
  const c = contaInfo();
  if (!c) { el.innerHTML = `<div class="big"><div class="row"><span class="mut">Conta corrente</span><button class="lnk" id="salB">Informar saldo</button></div><small class="mut">Informe o saldo de hoje ou importe um extrato para ver quanto sobra depois da fatura.</small></div>`; return; }
  const ln = (l, v, cls = '', sm = '') => `<div class="cl"><span>${l}${sm ? `<small class="mut">${sm}</small>` : ''}</span><b class="num ${cls}">${v}</b></div>`;
  el.innerHTML = `<div class="big"><div class="row"><span class="mut">Conta corrente · sobra depois da fatura</span><button class="lnk" id="salB">Atualizar saldo</button></div>
    <b class="num ${c.sobra < 0 ? 'neg' : ''}">${brl(c.sobra)}</b>
    ${ln('Saldo na conta hoje', brl(c.bal), '', `${c.sd.src === 'manual' ? 'informado' : 'extrato'} de ${dmy(c.sd.d)}${c.after ? ` + ${c.after} lançamento${c.after > 1 ? 's' : ''} depois` : ''}`)}
    ${c.fat ? ln(`Fatura do cartão${c.fatVenc ? ' · vence ' + dmy(c.fatVenc) : ''}`, '− ' + brl(c.fat), 'neg') : ''}
    ${c.outN ? ln('Outras contas previstas', (c.outros >= 0 ? '− ' : '+ ') + brl(Math.abs(c.outros)), c.outros > 0 ? 'neg' : 'pos', `até ${dmy(c.end)}`) : ''}
    ${c.aRec > 0.005 ? ln('A receber (aba Pessoas)', '+ ' + brl(c.aRec), 'pos') + ln('<b>Sobra quando receber</b>', brl(c.sobra2)) : ''}
  </div>`;
}
function askSaldo() {
  const c = contaInfo();
  const v = prompt('Saldo da conta corrente hoje (R$):', c ? c.bal.toFixed(2).replace('.', ',') : '');
  if (v === null) return;
  const n = parseV(v); if (!isFinite(n)) { toast('Valor inválido'); return; }
  store.setCfg('saldo', { v: n, d: TODAY, src: 'manual' }); toast('Saldo atualizado');
}
// Guarda o saldo do extrato importado, se for mais recente que o atual.
function saveSaldo(batches) {
  const b = batches.filter(b => b.saldo && !b.card).sort((a, b) => a.saldo.d < b.saldo.d ? 1 : -1)[0];
  if (b && (!CFG.saldo || b.saldo.d >= CFG.saldo.d)) store.setCfg('saldo', { v: b.saldo.v, d: b.saldo.d, src: b.file.name });
}

function renderKpis(mt, real) {
  const mine = sum(real.filter(isMine)), ter = sum(real.filter(isTer)), inc = sum(real.filter(isInc)), rb = sum(real.filter(isRb));
  const prev = sum(mt.filter(x => x.p && x.t === 'd'));
  const nd = M === TODAY.slice(0, 7) ? +TODAY.slice(8) : daysIn(M);
  const hoje = sum(TX.filter(x => x.d === TODAY && isMine(x) && !x.p));
  const aRec = people().reduce((s, p) => s + Math.max(0, p.g - p.r), 0);
  const saldo = inc - mine; // só o que é seu: o acerto com outras pessoas fica na aba Pessoas
  const K = [
    ['Meus gastos', brl(mine), `média ${brl(mine / Math.max(1, nd))}/dia` + (prev ? ` · previsto +${brl(prev)}` : ''), 'wide'],
    ['De outras pessoas', brl(ter), `a receber: ${brl(aRec)}`],
    ['Receitas', brl(inc), rb ? `+ ${brl(rb)} de reembolsos` : 'sem reembolsos'],
    ['Resultado do mês', brl(saldo), 'receitas − meus gastos', '', saldo < 0 ? 'neg' : 'pos'],
    ['Gasto hoje', brl(hoje), dmy(TODAY)]
  ];
  $('kpis').innerHTML = K.map(k => `<div class="kpi ${k[3] || ''}"><span>${k[0]}</span><b class="num ${k[4] || ''}">${k[1]}</b><small>${esc(k[2])}</small></div>`).join('');
}

function renderDays(real) {
  const N = daysIn(M), dm = Array(N).fill(0), dt = Array(N).fill(0);
  for (const x of real) { const i = +x.d.slice(8) - 1; if (isMine(x)) dm[i] += x.v; else if (isTer(x)) dt[i] += x.v; }
  const mx = Math.max(1, ...dm.map((v, i) => v + dt[i]));
  $('days').innerHTML = dm.map((v, i) => { const d = `${M}-${pad(i + 1)}`; return `<button data-d="${d}" class="${d === TODAY ? 'today' : ''}${F.day === d ? ' sel' : ''}" aria-label="Dia ${i + 1}: ${brl(v)}${dt[i] ? ' + ' + brl(dt[i]) + ' de outras pessoas' : ''}"><span>${dt[i] ? `<i class="t" style="height:${dt[i] / mx * 100}%"></i>` : ''}<i style="height:${v / mx * 100}%"></i></span></button>`; }).join('');
  $('dlab').innerHTML = `<span>1</span><span>${Math.ceil(N / 2)}</span><span>${N}</span>`;
  $('daySel').textContent = 'maior dia ' + brl(Math.max(0, ...dm));
}

// Compras no cartão por titular (dependentes incluídos). Valem as compras com data no mês, como no resto do app.
function cardByHolder(list) {
  const by = new Map(WHO().map(w => [w, 0]));
  for (const x of list) if (x.o === 'cartao' && x.t === 'd') { const q = x.q || WHO()[0]; by.set(q, (by.get(q) || 0) + x.v); }
  return by;
}
function renderCards(real) {
  const by = cardByHolder(real), tot = [...by.values()].reduce((a, b) => a + b, 0);
  if (!tot) { $('cards').innerHTML = '<p class="mut">Nenhuma compra no cartão neste mês.</p>'; return; }
  const mx = Math.max(1, ...by.values());
  $('cards').innerHTML = `<button class="cat" data-card=""><span><b>Todos os cartões</b></span><b class="num">${brl(tot)}</b></button>` +
    [...by].filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]).map(([q, v]) => `<button class="cat" data-card="${esc(q)}"><span>${esc(q)} <small class="mut" style="display:inline">${Math.round(v / tot * 100)}%</small></span><b class="num">${brl(v)}</b><span class="bar"><i style="width:${v / mx * 100}%"></i></span></button>`).join('');
}

function renderCats(real) {
  const bc = {}; for (const x of real.filter(isMine)) bc[x.c] = (bc[x.c] || 0) + x.v;
  const B = CFG.budgets || {};
  for (const c in B) if (B[c] > 0 && !(c in bc)) bc[c] = 0;
  const cs = Object.entries(bc).sort((a, b) => b[1] - a[1]); const cm = Math.max(1, ...cs.map(c => Math.max(c[1], B[c[0]] || 0)));
  $('cats').innerHTML = cs.length ? cs.map(([c, v]) => { const b = B[c] || 0, over = b && v > b; const w = b ? Math.min(100, v / b * 100) : v / cm * 100; return `<button class="cat" data-c="${esc(c)}"><span>${esc(c)}</span><b class="num${over ? ' neg' : ''}">${brl(v)}</b><span class="bar"><i class="${over ? 'over' : ''}" style="width:${w}%"></i></span>${b ? `<small>${over ? 'Passou ' + brl(v - b) + ' do' : 'Restam ' + brl(b - v) + ' de'} ${brl(b)}</small>` : ''}</button>`; }).join('') : '<p class="mut">Nenhum gasto seu neste mês.</p>';
}

function renderChips() {
  const base = [['', 'Tudo'], ['mine', 'Só minhas'], ['ter', 'De outras pessoas'], ['r', 'Receitas'], ['p', 'Previstos']];
  let h = base.map(([k, l]) => `<button class="chip" data-kind="${k}" aria-pressed="${F.kind === k}">${l}</button>`).join('');
  if (F.c) h = `<button class="chip" data-clr="c" aria-pressed="true">${esc(F.c)} ✕</button>` + h;
  if (F.day) h = `<button class="chip" data-clr="day" aria-pressed="true">Dia ${dmy(F.day)} ✕</button>` + h;
  if (F.ter) h = `<button class="chip" data-clr="ter" aria-pressed="true">${esc(F.ter)} ✕</button>` + h;
  $('qChips').innerHTML = h;
  const on = (o, w) => F.o === o && F.w === w;
  $('qCard').innerHTML = `<button class="chip" data-co="" data-cw="" aria-pressed="${on('', '')}">Conta e cartão</button><button class="chip" data-co="cartao" data-cw="" aria-pressed="${on('cartao', '')}">Todos os cartões</button>` +
    WHO().map(w => `<button class="chip" data-co="cartao" data-cw="${esc(w)}" aria-pressed="${on('cartao', w)}">Cartão ${esc(w)}</button>`).join('') +
    `<button class="chip" data-co="conta" data-cw="" aria-pressed="${on('conta', '')}">Só conta</button>`;
  $('qFat').hidden = F.o !== 'cartao';
  for (const b of $('qFat').children) b.setAttribute('aria-pressed', String(!!F.fat === (b.dataset.fat === '1')));
  const act = $('qCard').querySelector('[aria-pressed=true]');
  $('qCard').scrollLeft = act ? Math.max(0, act.offsetLeft - $('qCard').offsetLeft - 40) : 0;
}
function renderFilters() {
  if ($('filt').dataset.ok) return; $('filt').dataset.ok = 1;
  $('filt').innerHTML = `<select id="qC" class="full" aria-label="Categoria"><option value="">Todas as categorias</option>${[...CATS.d, ...CATS.r, ...CATS.t].map(c => `<option>${esc(c)}</option>`).join('')}</select><select id="qO" aria-label="Origem"><option value="">Toda origem</option>${Object.entries(ORIG).map(([k, v]) => `<option value="${k}">${v}</option>`).join('')}</select><select id="qW" aria-label="Titular"><option value="">Todo titular</option>${WHO().map(w => `<option>${esc(w)}</option>`).join('')}</select><label class="chk full"><input type="checkbox" id="qTr"> Mostrar transferências e pagamentos de fatura</label>`;
  const on = (id, k, fn = el => el.value) => $(id).addEventListener('change', () => { F[k] = fn($(id)); showN = 150; render(); });
  on('qC', 'c'); on('qO', 'o'); on('qW', 'w'); on('qTr', 'tr', el => el.checked);
}

// Quadro da fatura: para cada cartão, quanto é de cada dono e quanto disso é parcela.
function donoBox(L) {
  const me = WHO()[0], cards = new Map();
  for (const x of L) {
    const sg = x.t === 'r' ? -1 : x.t === 'd' ? 1 : 0; if (!sg) continue;
    const q = x.q || me, c = cards.get(q) || { tot: 0, d: new Map() }; cards.set(q, c);
    const o = (x._t || me).trim(), e = c.d.get(o) || { v: 0, p: 0 }; c.d.set(o, e);
    c.tot += sg * x.v; e.v += sg * x.v; if (x.n && /^parcela/.test(x.n)) e.p += sg * x.v;
  }
  const order = WHO();
  const cs = [...cards].sort((a, b) => (order.indexOf(a[0]) + 99) % 99 - (order.indexOf(b[0]) + 99) % 99);
  return `<div class="dono">${cs.map(([q, c]) => `<div class="dc"><div class="cl"><b>Cartão ${esc(q)}</b><b class="num">${brl(c.tot)}</b></div>${[...c.d].sort((a, b) => b[1].v - a[1].v).map(([o, e]) => `<div class="cl"><span>${esc(o)}${e.p > 0.005 ? `<small class="mut">parcelas ${brl(e.p)}</small>` : ''}</span><span class="num">${brl(e.v)}</span></div>`).join('')}</div>`).join('')}</div>`;
}
function renderList(mt) {
  renderFilters(); renderChips(); $('qC').value = F.c; $('qO').value = F.o; $('qW').value = F.w;
  const q = norm(F.q);
  let L = mt.filter(x => (F.tr || x.t !== 't' || F.c) && (!F.c || x.c === F.c) && (!F.o || x.o === F.o) && (!F.w || x.q === F.w) && (!F.day || x.d === F.day) && (!q || norm(x.s + ' ' + (x._t || '') + ' ' + (x.n || '') + ' ' + x.c).includes(q)));
  if (F.kind === 'mine') L = L.filter(x => x.t === 'd' && !x._t);
  else if (F.kind === 'ter') L = L.filter(x => x._t);
  else if (F.kind === 'r') L = L.filter(x => x.t === 'r');
  else if (F.kind === 'p') L = L.filter(x => x.p);
  if (F.ter) { // pessoa: todos os meses, com os Pix recebidos dela (ainda não confirmados como reembolso)
    const fn = nrm(F.ter).split(/\s+/)[0], re = new RegExp('\\b' + fn + '\\b');
    L = L.filter(x => x._t === F.ter || (x.t === 'r' && x.o !== 'cartao' && !x.p && !has(x, 'terc') && re.test(nrm(x.s))));
  }
  const byFatV = F.o === 'cartao' && F.fat && !F.ter;
  const dOf = x => byFatV ? (x.dc || x.d) : x.d; // na fatura, cada compra na data em que foi feita
  L.sort((a, b) => dOf(a) < dOf(b) ? 1 : dOf(a) > dOf(b) ? -1 : (b.v - a.v));
  const byDay = {}; for (const x of L) if (isMine(x) && !x.p) byDay[x.d] = (byDay[x.d] || 0) + x.v;
  let resumo = `${F.ter ? 'Todos os meses · ' : ''}${L.length} lançamentos · débitos ${brl(sum(L.filter(x => x.t === 'd' && !x.p)))}`;
  if (F.o === 'cartao' && F.fat && !F.ter) {
    const vs = [...new Set(L.map(x => x.f).filter(Boolean))].sort();
    const real = L.filter(x => !x.p);
    resumo = `Fatura${vs.length ? ' com vencimento ' + vs.map(dmy).join(', ') : ' de ' + mLabel(M)} · ${L.length} lançamentos · total ${brl(sum(real.filter(x => x.t === 'd')) - sum(real.filter(x => x.t === 'r')))}<br>seu ${brl(sum(real.filter(isMine)))} · a receber ${brl(sum(real.filter(isTer)))}`;
  }
  if (byFatV) resumo += donoBox(L.filter(x => !x.p));
  else if (F.o === 'cartao' && !F.w) {
    const by = cardByHolder(L.filter(x => !x.p));
    resumo += '<br>' + [...by].filter(([, v]) => v > 0).map(([q, v]) => `${esc(q)} ${brl(v)}`).join(' · ');
  }
  let h = `<p class="mut sm" style="margin:6px 0 0">${resumo}</p>`, cur = '';
  for (const x of L.slice(0, showN)) {
    if (dOf(x) !== cur) { cur = dOf(x); h += `<div class="dh"><span>${dmy(cur)}${cur === TODAY ? ' · hoje' : ''}</span><span>${!byFatV && byDay[cur] ? brl(byDay[cur]) : ''}</span></div>`; }
    const sg = x.t === 'r' ? '+' : x.t === 't' ? '' : '−';
    h += `<button class="tx${x.p ? ' prev' : ''}${x.t === 't' ? ' tr' : ''}${SEL ? ' sel' : ''}" data-id="${esc(x.id)}">${SEL ? `<span class="ck"><input type="checkbox" tabindex="-1" ${SEL.has(x.id) ? 'checked' : ''} ${x.t !== 'd' ? 'disabled' : ''}></span>` : ''}<b>${esc(x.s)}${x._t ? `<span class="tag${isRb(x) ? ' ok' : ''}">${isRb(x) ? 'reembolso de ' : 'de '}${esc(x._t)}${x._r ? ' · regra' : ''}</span>` : ''}</b><span class="v ${x.t === 'r' ? 'pos' : ''}">${sg} ${brl(x.v).replace('R$', '').trim()}</span><small>${esc(x.c)} · ${ORIG[x.o] || esc(x.o)}${x.o === 'cartao' && x.q ? ' · ' + esc(x.q) : ''}${x.n ? ' · ' + esc(x.n) : ''}${x.p ? ' · previsto' : ''}${x.dc && !byFatV ? ' · compra em ' + dmy(x.dc) : ''}${compM(x) !== x.d.slice(0, 7) ? ' · conta em ' + mLabel(compM(x)) : ''}</small>${x.raw ? `<small class="raw">${esc(x.raw)}</small>` : ''}</button>`;
  }
  if (L.length > showN) h += `<button class="more" id="moreB">Mostrar mais ${Math.min(150, L.length - showN)}</button>`;
  if (!L.length) h += `<p class="mut">${TX.length ? 'Nada encontrado com esses filtros neste mês.' : 'Nenhum lançamento ainda. Toque em + para começar, ou importe um extrato em Ajustes.'}</p>`;
  $('list').innerHTML = h;
}

// Pix recebidos (ainda como receita) de alguém que tem despesas marcadas, nos últimos 90 dias.
function pixFrom(name) {
  const fn = nrm(name).split(/\s+/)[0]; if (!fn) return [];
  const re = new RegExp('\\b' + fn + '\\b'), from = shiftD(TODAY, -90);
  return TX.filter(x => x.t === 'r' && x.o !== 'cartao' && !x.p && x.c === 'Pix recebido' && !has(x, 'terc') && x.d >= from && re.test(nrm(x.s))).sort((a, b) => a.d < b.d ? 1 : -1).slice(0, 6);
}
function renderPeople() {
  const P = people();
  $('ter').innerHTML = P.length ? P.map(p => {
    const s = p.g - p.r;
    const st = e => { const f = e.g - e.r; return e.open ? `<span class="mut">em aberto · fecha ${dmy(e.close)}</span>` : f > 0.005 ? `<span class="neg">falta ${brl(f)}</span>` : f < -0.005 ? `<span class="pos">pago a mais ${brl(-f)}</span>` : '<span class="pos">quitada</span>'; };
    const fats = p.fats ? `<div class="fats">${p.fats.slice(0, 6).map(e => `<div class="nx"><span>Fatura ${mLabel(e.V)}<br><small class="mut">vence ${dmy(e.venc)} · compras ${brl(e.g)} · recebido ${brl(e.r)}</small></span><b class="sm">${st(e)}</b></div>`).join('')}</div>` : '';
    const cand = !p.dep && s > 0.005 ? pixFrom(p.n) : [];
    const cands = cand.length ? `<div class="fats"><small class="mut">Pix recebidos de ${esc(p.n)}: algum é reembolso?</small>${cand.map(x => `<div class="nx"><span>${dmy(x.d)} · ${brl(x.v)}<br><small class="mut">${esc(x.s)}</small></span><button data-cr="${esc(x.id)}" data-cn="${esc(p.n)}">É reembolso</button></div>`).join('')}</div>` : '';
    const sub = p.dep ? `cartão dependente · paga a fatura de cada mês${p.fats && p.fats[0] && p.fats[0].open ? '' : ''}` : `comprado ${brl(p.g)} · devolvido ${brl(p.r)}`;
    return `<div class="person"><div class="hd"><b style="font-size:18px">${esc(p.n)}</b><b class="num ${s > 0.005 ? 'neg' : 'pos'}">${s > 0.005 ? brl(s) : s < -0.005 ? 'crédito ' + brl(-s) : 'em dia'}</b></div><small class="mut">${sub}${p.fn ? ` · mais ${brl(p.f)} em ${p.fn} parcela${p.fn > 1 ? 's' : ''} futura${p.fn > 1 ? 's' : ''}` : ''}</small>${fats}${cands}${p.rules.map(r => `<div class="sm" style="margin-top:6px">${esc(r.s)} · parcelas ${r.de === r.ate ? pad(r.de) : pad(r.de) + ' a ' + pad(r.ate)}/${pad(r.tot)} de ${brl(r.v)} <button class="lnk" data-rr="${esc(r.id)}">remover regra</button></div>`).join('')}<div class="acts"><button data-tf="${esc(p.n)}">Ver lançamentos</button>${s > 0.005 ? `<button class="primary" data-rb="${esc(p.n)}" data-v="${s.toFixed(2)}">Registrar reembolso</button>` : ''}</div></div>`;
  }).join('') : '<p class="mut">Nenhuma despesa marcada como de outra pessoa ainda. Toque em um lançamento e preencha "É de outra pessoa". Em compras parceladas, escolha se vale só para aquela parcela, para as próximas ou para todas.</p>';
}

function ownerOf(p) { const q = parc(p[1]); if (!q) return ''; const r = (CFG.regras || []).find(r => samePurchase(r, p[0], '', q.y, p[2]) && q.x >= r.de && q.x <= r.ate); return r ? r.terc : ''; }
function renderNext() {
  const f = CFG.fatura, P = CFG.parc || [], T = CFG.parcTot || {};
  const fut = TX.filter(x => x.p && x.d >= TODAY).sort((a, b) => a.d < b.d ? -1 : 1);
  let h = '';
  if (f && f.venc >= TODAY) h += `<div class="big"><span class="mut">Fatura do cartão vence ${dmy(f.venc)}</span><b class="num">${brl(f.valor)}</b><small class="mut">Débito automático na conta</small></div>`;
  h += fut.filter(x => x.c !== 'Pagamento de fatura').map(x => `<div class="nx"><span>${esc(x.s)}<br><small class="mut">${dmy(x.d)} · ${esc(x.c)}</small></span><b class="num">${brl(x.v)}</b></div>`).join('');
  if (P.length) {
    const pt = P.reduce((a, p) => a + (ownerOf(p) ? p[2] : 0), 0);
    h += `<div class="big" style="margin-top:12px"><span class="mut">Parcelas já contratadas</span><b class="num">${brl(T.prox)}</b><small class="mut">na próxima fatura${pt ? ` (${brl(pt)} de outras pessoas)` : ''} · mais ${brl(T.demais)} nas seguintes</small></div><details><summary>Ver ${P.length} parcelas da próxima fatura</summary>${P.map(p => { const o = ownerOf(p); return `<div class="nx"><span>${esc(p[0])}${o ? `<span class="tag">de ${esc(o)}</span>` : ''}<br><small class="mut">parcela ${esc(p[1])}</small></span><b class="num">${brl(p[2])}</b></div>`; }).join('')}</details>`;
  }
  $('next').innerHTML = h || '<p class="mut">Nada previsto.</p>';
}

function syncLine() {
  const st = store.status, el = $('syncSt');
  const n = TX.length + ' lançamentos';
  const last = st.last ? new Date(st.last).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '';
  const map = { ok: `${n} · salvo no Drive ${last}`, sync: 'Sincronizando com o Drive…', auth: st.msg, off: st.msg, local: `${n} · ${st.msg}`, offline: st.msg, error: 'Erro ao sincronizar: ' + st.msg + ' (toque para tentar de novo)' };
  el.textContent = map[st.state] || n;
  el.classList.toggle('warn', ['auth', 'off', 'error'].includes(st.state));
}

// ---------- abas ----------
function setTab(t) {
  TAB = t; local.set('tab', t);
  for (const s of document.querySelectorAll('.tab')) s.hidden = s.id !== 'tab-' + t;
  for (const b of $('tabs').children) { if (b.dataset.tab === t) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current'); }
  if (t !== 'lanc' && SEL) endSel();
  window.scrollTo(0, 0);
  render();
}
$('tabs').addEventListener('click', e => { const b = e.target.closest('button'); if (b) setTab(b.dataset.tab); });

// ---------- folha (sheet) ----------
function openSheet(html) { $('sheet').innerHTML = html; $('ov').hidden = false; document.body.style.overflow = 'hidden'; }
function closeSheet() { $('sheet').onchange = $('sheet').onclick = null; $('ov').hidden = true; $('sheet').innerHTML = ''; document.body.style.overflow = ''; }
$('ov').addEventListener('click', e => { if (e.target === $('ov')) closeSheet(); });
document.addEventListener('keydown', e => { if (e.key === 'Escape' && !$('ov').hidden) closeSheet(); });
const opts = (arr, val) => arr.map(a => Array.isArray(a) ? `<option value="${esc(a[0])}" ${a[0] === val ? 'selected' : ''}>${esc(a[1])}</option>` : `<option ${a === val ? 'selected' : ''}>${esc(a)}</option>`).join('');

// ---------- novo lançamento (botão +) ----------
function knownDescs() { const m = new Map(); for (const x of [...TX].sort((a, b) => (a.u || 0) - (b.u || 0))) m.set(norm(x.s), x); return m; }
function openAdd(pre = {}) {
  let t = pre.t || 'd';
  let cat = pre.c || local.get('cat.' + t, CATS[t][0]);
  const K = knownDescs();
  $('dl').innerHTML = [...K.values()].slice(-300).map(x => `<option value="${esc(x.s)}">`).join('');
  openSheet(`<h2 id="shT">Novo lançamento</h2>
  <div class="form">
    <div class="seg full" id="aT">${TIPOS.map(([k, l]) => `<button type="button" data-t="${k}" aria-pressed="${k === t}">${l}</button>`).join('')}</div>
    <label class="full">Valor (R$)<input id="aV" class="bigv" inputmode="decimal" placeholder="0,00" autocomplete="off" value="${esc(pre.v || '')}"></label>
    <label class="full">Descrição<input id="aS" placeholder="Ex.: padaria, Uber, farmácia" list="dl" autocomplete="off" value="${esc(pre.s || '')}"></label>
    <div class="full"><span class="mut sm">Categoria</span><div class="chips" id="aC" style="margin-top:4px"></div></div>
    <details class="full" id="aMore" ${pre.terc ? 'open' : ''}><summary>Data, origem, titular, outra pessoa</summary><div class="form">
      <label>Data<input id="aD" type="date" value="${TODAY}"></label>
      <label>Origem<select id="aO">${opts(Object.entries(ORIG), pre.o || local.get('orig', 'cartao'))}</select></label>
      <label>Cartão / titular<select id="aQ">${opts(WHO(), WHO()[0])}</select></label>
      <label id="aTl"><span id="aTt">É de outra pessoa?</span><input id="aTe" list="pl" placeholder="Vazio = sua" value="${esc(pre.terc || '')}"></label>
      <label class="chk full"><input type="checkbox" id="aP"> Ainda não aconteceu (previsto)</label>
    </div></details>
  </div>
  <div class="acts"><button class="primary" id="aOk">Adicionar</button><button id="aNo">Cancelar</button></div>`);
  const chips = () => {
    const L = CATS[t].includes(cat) ? CATS[t] : [cat, ...CATS[t]];
    $('aC').innerHTML = L.map(c => `<button type="button" class="chip" data-c="${esc(c)}" aria-pressed="${c === cat}">${esc(c)}</button>`).join('');
    $('aTt').textContent = t === 'r' ? 'Reembolso de quem?' : 'É de outra pessoa?';
    $('aTl').style.display = t === 't' ? 'none' : '';
  };
  const setType = k => { t = k; for (const b of $('aT').children) b.setAttribute('aria-pressed', b.dataset.t === k); cat = local.get('cat.' + k, CATS[k][0]); if (k === 'r' && $('aTe').value) cat = RB; chips(); };
  chips();
  $('aT').onclick = e => { const b = e.target.closest('button'); if (b) setType(b.dataset.t); };
  $('aC').onclick = e => { const b = e.target.closest('.chip'); if (!b) return; cat = b.dataset.c; chips(); };
  $('aS').addEventListener('input', () => { const k = K.get(norm($('aS').value)); if (k && k.t === t) { cat = k.c; if (k.o) $('aO').value = k.o; chips(); } });
  $('aNo').onclick = closeSheet;
  $('aOk').onclick = () => {
    const v = parseV($('aV').value);
    if (!(v > 0)) { $('aV').focus(); toast('Informe um valor maior que zero'); return; }
    const terc = $('aTe').value.trim();
    let c = cat; if (t === 'r' && terc) c = RB;
    const x = { d: $('aD').value || TODAY, s: $('aS').value.trim() || c, v, c, t, o: $('aO').value, q: $('aQ').value, src: 'manual' };
    if (terc && t !== 't') x.terc = terc;
    if ($('aP').checked) x.p = 1;
    local.set('cat.' + t, cat); local.set('orig', x.o);
    store.putTx(store.newId(), x);
    closeSheet(); toast('Lançamento adicionado');
    if (x.d.slice(0, 7) !== M) { M = x.d.slice(0, 7); render(); }
  };
  setTimeout(() => $('aV').focus(), 50);
}
$('fab').onclick = () => openAdd();

// ---------- edição ----------
function openEdit(id) {
  const x = TX.find(t => t.id === id); if (!x) return;
  const t = x.t, pp = parc(x.n);
  openSheet(`<h2 id="shT">Editar lançamento</h2><div class="form">
    <label class="full">Descrição<input id="eS" value="${esc(x.s)}"></label>
    <label>Valor (R$)<input id="eV" inputmode="decimal" value="${x.v.toFixed(2).replace('.', ',')}"></label>
    <label>Data<input id="eD" type="date" value="${esc(x.d)}"></label>
    <label>Tipo<select id="eT">${opts(TIPOS, t)}</select></label>
    <label>Categoria<select id="eC"></select></label>
    <label>Origem<select id="eO">${opts(Object.entries(ORIG), x.o)}</select></label>
    <label>Cartão / titular<select id="eQ">${opts(WHO().includes(x.q) || !x.q ? WHO() : [x.q, ...WHO()], x.q)}</select></label>
    <label class="full" id="eTl">É de outra pessoa? (nome)<input id="eTe" value="${esc(x._t || '')}" list="pl" placeholder="Vazio = despesa sua"></label>
    ${pp && t === 'd' ? `<fieldset class="full scope"><legend>Compra parcelada (parcela ${pad(pp.x)} de ${pad(pp.y)}): vale para</legend>${[['so', 'Só esta parcela'], ['prox', `Esta e as próximas (${pad(pp.x)} a ${pad(pp.y)})`], ['todas', `Todas as parcelas (01 a ${pad(pp.y)})`]].map(o => `<label class="chk"><input type="radio" name="sc" value="${o[0]}" ${o[0] === (x._r ? (x._r.de === 1 ? 'todas' : 'prox') : 'so') ? 'checked' : ''}> ${o[1]}</label>`).join('')}${x._r ? `<small class="mut">Hoje segue uma regra: parcelas ${pad(x._r.de)} a ${pad(x._r.ate)} são de ${esc(x._r.terc)}.</small>` : ''}</fieldset>` : ''}
    ${x.n || x.src ? `<p class="mut full sm" style="margin:0">${esc([x.n, x.src && x.src !== 'manual' ? 'origem: ' + x.src : ''].filter(Boolean).join(' · '))}</p>` : ''}
    <label class="chk full"><input type="checkbox" id="eP" ${x.p ? 'checked' : ''}> Ainda não aconteceu (previsto)</label>
  </div><div class="acts"><button class="primary" id="eOk">Salvar</button><button id="eNo">Cancelar</button><button class="danger" id="eDel">Excluir</button></div>`);
  const cat = () => { const tt = $('eT').value; const L = CATS[tt].includes(x.c) ? CATS[tt] : [x.c, ...CATS[tt]]; $('eC').innerHTML = opts(L, tt === t ? x.c : CATS[tt][0]); $('eTl').style.display = tt === 't' ? 'none' : ''; };
  cat(); $('eT').addEventListener('change', cat);
  $('eNo').onclick = closeSheet;
  $('eDel').onclick = () => { closeSheet(); delTx(id); };
  $('eOk').onclick = () => {
    const v = parseV($('eV').value); if (!(v > 0)) { $('eV').focus(); return; }
    const { id: _, _t, _r, ...body } = x;
    const n = { ...body, s: $('eS').value.trim() || x.s, v, d: $('eD').value || x.d, t: $('eT').value, c: $('eC').value, o: $('eO').value, q: $('eQ').value };
    const tc = $('eTe').value.trim(); if (tc && n.t !== 't') n.terc = tc; else if (!tc && x._dep) n.terc = ''; else delete n.terc;
    const sc = (document.querySelector('input[name=sc]:checked') || {}).value || 'so';
    if (pp && n.t === 'd' && sc !== 'so') { applyRule(x, pp, sc, tc); delete n.terc; }
    else if (pp && n.t === 'd' && x._r && !tc) n.terc = '';
    if (n.t === 'r' && n.terc) n.c = RB;
    if ($('eP').checked) n.p = 1; else delete n.p;
    store.putTx(id, n); closeSheet(); toast('Alterações salvas');
  };
}
function applyRule(x, pp, sc, tc) {
  const from = sc === 'todas' ? 1 : pp.x;
  const R = (CFG.regras || []).map(r => ({ ...r })).filter(r => { if (!samePurchase(r, x.s, x.q, pp.y, x.v)) return true; if (r.de >= from) return false; r.ate = Math.min(r.ate, from - 1); return r.ate >= r.de; });
  if (tc) R.push({ id: 'r' + Date.now().toString(36), s: x.s, q: x.q || '', tot: pp.y, v: x.v, terc: tc, de: from, ate: pp.y });
  store.setCfg('regras', R);
  const upd = [];
  for (const y of TX) {
    if (y.id === x.id || y.t !== 'd' || !has(y, 'terc')) continue;
    const q = parc(y.n); if (!q || q.x < from || !samePurchase({ s: x.s, q: x.q, tot: pp.y, v: x.v }, y.s, y.q, q.y, y.v)) continue;
    const { id, _t, _r, ...b } = y; delete b.terc; upd.push([id, b]);
  }
  store.putMany(upd);
}
function removeRule(id) { const old = CFG.regras || []; store.setCfg('regras', old.filter(r => r.id !== id)); toast('Regra removida', () => store.setCfg('regras', old)); }
function delTx(id) { const old = TX.find(x => x.id === id); if (!old) return; store.delTx(id); toast('Lançamento excluído', () => store.putTx(id, old)); }

// ---------- orçamentos ----------
function openBudgets() {
  const B = CFG.budgets || {};
  openSheet(`<h2 id="shT">Orçamento mensal por categoria</h2><p class="mut" style="font-size:14px;margin-top:0">Deixe vazio para não acompanhar. Vale só para os seus gastos.</p>${CATS.d.map(c => `<label class="bud"><span>${esc(c)}</span><input data-c="${esc(c)}" inputmode="decimal" placeholder="—" value="${B[c] ? String(B[c]).replace('.', ',') : ''}"></label>`).join('')}<div class="acts"><button class="primary" id="bOk">Salvar</button><button id="bNo">Cancelar</button></div>`);
  $('bNo').onclick = closeSheet;
  $('bOk').onclick = () => { const nb = {}; for (const el of $('sheet').querySelectorAll('input[data-c]')) { const v = parseV(el.value); if (v > 0) nb[el.dataset.c] = v; } store.setCfg('budgets', nb); closeSheet(); toast('Orçamentos salvos'); };
}

// ---------- ajustes ----------
function openSettings() {
  const cfgd = drive.configured(), on = drive.hasToken();
  const s = CFG.sync || {};
  openSheet(`<h2 id="shT">Ajustes</h2><div class="set">
  <h3>Google Drive</h3>
  ${!cfgd ? `<p class="mut">O Client ID do Google ainda não foi configurado em <code>config.js</code>. Enquanto isso, os dados ficam só neste aparelho. Veja o LEIA-ME.md.</p>` :
    `<p>${on ? 'Conectado. Os lançamentos ficam no arquivo <b>' + esc(window.APP_CONFIG.dataFileName) + '</b> do seu Drive.' : 'Desconectado. Conecte para guardar e sincronizar os dados no seu Drive.'}</p>
     <div class="acts">${on ? '<button id="gSync">Sincronizar agora</button><button id="gOut">Desconectar</button>' : '<button class="primary" id="gIn">Conectar ao Google Drive</button>'}</div>`}
  <h3>Importar extratos</h3>
  <p class="mut">Extratos e faturas de qualquer banco em PDF, Excel (XLSX/XLS), OFX ou CSV da pasta <b>${esc(s.folder || window.APP_CONFIG.importFolder)}</b> do Drive. Cada arquivo entra uma vez; duplicatas são ignoradas. Ao abrir o app, ele procura arquivos novos uma vez por dia.</p>
  ${s.lastRun ? `<p class="mut sm">Última verificação: ${new Date(s.lastRun).toLocaleString('pt-BR')} · ${(s.files || []).length} arquivos já importados${s.note ? ' · ' + esc(s.note) : ''}</p>` : ''}
  <div class="acts">${cfgd ? '<button class="primary" id="iDrive">Buscar no Drive agora</button>' : ''}<button id="iFile">Importar arquivo do aparelho</button></div>
  <label class="mut sm" style="display:grid;gap:4px;margin-top:8px">Pasta do Drive<input id="iFolder" value="${esc(s.folder || window.APP_CONFIG.importFolder)}"></label>
  <h3>Pessoas</h3>
  <label class="mut sm" style="display:grid;gap:4px">Titulares dos cartões (separados por vírgula). O primeiro é você; as compras nos cartões dos demais são deles, e o Pix que eles mandam abate o que devem<input id="sWho" value="${esc(WHO().join(', '))}"></label>
  <label class="mut sm" style="display:grid;gap:4px;margin-top:8px">Seus nomes no extrato (Pix/TED para você mesmo vira "Entre contas")<input id="sOwn" value="${esc((CFG.ownNames || []).join(', '))}" placeholder="Ex.: Nome Sobrenome"></label>
  <label class="chk" style="margin-top:8px"><input type="checkbox" id="sSal"${CFG.salNext !== false ? ' checked' : ''}> Salário que entra a partir do dia 20 conta no mês seguinte</label>
  <div class="acts"><button id="sSave">Salvar pessoas e pasta</button></div>
  <h3>Backup</h3>
  <p class="mut">Baixe uma cópia de tudo ou restaure um arquivo .json (por exemplo, a migração do app antigo). Restaurar mescla com o que já existe.</p>
  <div class="acts"><button id="bDown">Baixar backup</button><button id="bUp">Restaurar backup</button></div>
  <h3>Aparência</h3>
  <div class="seg" id="thSeg">${[['', 'Automático'], ['light', 'Claro'], ['dark', 'Escuro']].map(([k, l]) => `<button data-th="${k}" aria-pressed="${(local.get('theme', '')) === k}">${l}</button>`).join('')}</div>
  </div><div class="acts"><button id="sClose">Fechar</button></div>`);
  const bind = (id, fn) => { const el = $(id); if (el) el.onclick = fn; };
  bind('sClose', closeSheet);
  bind('gIn', async () => { try { await drive.signIn(true); closeSheet(); toast('Conectado ao Drive'); await store.sync(); } catch (e) { toast(e.message); } });
  bind('gOut', () => { drive.signOut(); store.sync(); closeSheet(); toast('Desconectado. Os dados continuam neste aparelho.'); });
  bind('gSync', async () => { closeSheet(); try { await store.sync(); toast('Sincronizado'); } catch (e) { toast(e.message); } });
  bind('iDrive', () => { closeSheet(); importDrive(); });
  bind('iFile', () => { $('fileIn').dataset.mode = 'import'; $('fileIn').accept = imp.ACCEPT; $('fileIn').click(); });
  bind('bUp', () => { $('fileIn').dataset.mode = 'backup'; $('fileIn').accept = '.json,application/json'; $('fileIn').click(); });
  bind('bDown', () => { const blob = new Blob([JSON.stringify(store.exportBackup())], { type: 'application/json' }); const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = `minhas-despesas-backup-${TODAY}.json`; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 2000); });
  bind('sSave', () => {
    const who = $('sWho').value.split(',').map(s => s.trim()).filter(Boolean);
    const own = $('sOwn').value.split(',').map(s => s.trim()).filter(Boolean);
    if (who.length) store.setCfg('titulares', who);
    store.setCfg('ownNames', own);
    if ($('sSal').checked !== (CFG.salNext !== false)) store.setCfg('salNext', $('sSal').checked);
    const fo = $('iFolder').value.trim(); if (fo && fo !== (CFG.sync || {}).folder) store.setCfg('sync', { ...(CFG.sync || {}), folder: fo });
    $('filt').dataset.ok = ''; toast('Ajustes salvos');
  });
  $('thSeg').onclick = e => { const b = e.target.closest('button'); if (!b) return; local.set('theme', b.dataset.th); applyTheme(); for (const x of $('thSeg').children) x.setAttribute('aria-pressed', x === b); };
}
function applyTheme() { const t = local.get('theme', ''); if (t) document.documentElement.dataset.theme = t; else delete document.documentElement.dataset.theme; }

// ---------- importação ----------
$('fileIn').addEventListener('change', async e => {
  const files = [...e.target.files]; e.target.value = '';
  if (!files.length) return;
  if (e.target.dataset.mode === 'backup') {
    try { const n = store.importBackup(JSON.parse(await files[0].text())); closeSheet(); toast(`Backup restaurado: ${n >= 0 ? n + ' lançamentos novos' : 'dados mesclados'}`); }
    catch (err) { toast(err.message || 'Arquivo inválido'); }
    return;
  }
  const batches = [];
  for (const f of files) {
    const id = 'f' + norm(f.name).slice(0, 20) + f.size;
    batches.push(await makeBatch({ id, name: f.name, mimeType: f.type }, () => f.arrayBuffer()));
  }
  showImport(batches, null);
});

// Lê qualquer arquivo suportado: PDF (pdf.js), Excel (SheetJS), OFX/CSV (texto) ou planilha Google (exportada em CSV).
async function parseAny(f, getBytes, getCsv, pw) {
  const ctx = { titulares: WHO(), layouts: CFG.layouts || [] };
  if (getCsv) return imp.parseFile(f.name + '.csv', await getCsv(), ctx);
  const buf = await getBytes();
  if (imp.isPdf(f)) {
    const r = await imp.parsePdf(buf, f.name, WHO(), pw);
    if (!r.rows.length) throw new Error('não reconheci lançamentos neste PDF (tente exportar em Excel, OFX ou CSV, ou avise para ajustar o leitor)');
    return r;
  }
  if (imp.isSheet(f)) return imp.parseXlsx(buf, f.name, ctx);
  return imp.parseFile(f.name, imp.decode(buf), ctx);
}
// Um lote = um arquivo lido + o resultado da comparação com o que já existe. Guarda como reler (senha, colunas).
async function makeBatch(file, getBytes, getCsv, pw) {
  const b = { file, getBytes, getCsv, opts: {} };
  try { b.parsed = await parseAny(file, getBytes, getCsv, pw); }
  catch (err) { return { ...b, error: err.message || 'não consegui ler o arquivo', code: err.code, grid: err.grid, guess: err.guess, sig: err.sig }; }
  b.key = b.parsed.sig || 'n:' + norm(file.name).replace(/[\d_\-. ]+/g, ' ').trim();
  b.opts = { ...((CFG.importPrefs || {})[b.key] || {}) };
  return calcBatch(b);
}
function calcBatch(b) { return Object.assign(b, imp.buildBatch(b.file, b.parsed, store.txList(), CFG, b.opts)); }

async function ensureDrive() {
  if (drive.hasToken()) return true;
  try { await drive.signIn(true); return true; } catch (e) { toast(e.message); return false; }
}
// auto=true: verificação silenciosa ao abrir o app (uma vez por dia); só avisa se houver arquivo novo.
async function importDrive(auto = false) {
  if (auto ? !drive.hasToken() : !(await ensureDrive())) return;
  const folderName = (CFG.sync || {}).folder || window.APP_CONFIG.importFolder;
  if (!auto) toast('Procurando a pasta ' + folderName + '…');
  try {
    const folder = await drive.findFolder(folderName);
    const sync = { ...(CFG.sync || {}), folder: folderName, lastRun: new Date().toISOString() };
    if (!folder) {
      if (auto) return;
      await drive.createFolder(folderName);
      store.setCfg('sync', { ...sync, note: `pasta "${folderName}" criada no Drive; coloque nela os extratos e faturas (PDF, Excel, OFX ou CSV)` });
      toast(`Criei a pasta "${folderName}" no seu Drive. Coloque nela os extratos e faturas em PDF, Excel, OFX ou CSV.`);
      return;
    }
    const files = await drive.listFolder(folder.id);
    const done = new Map((sync.files || []).map(f => [f.id, f.modifiedTime]));
    const fresh = files.filter(f => done.get(f.id) !== f.modifiedTime && f.mimeType !== 'application/vnd.google-apps.folder');
    if (!CFG.saldo) { // uma vez: pega o saldo do extrato mais recente que já tinha sido importado
      const old = files.filter(f => done.has(f.id) && imp.supported(f) && !/fatura|cartao/.test(nrm(f.name))).sort((a, b) => (a.modifiedTime < b.modifiedTime ? 1 : -1))[0];
      if (old) { const b = await makeBatch(old, () => drive.downloadBytes(old.id), imp.isGoogleSheet(old) ? () => drive.exportCsv(old.id) : null); if (!b.error) saveSaldo([b]); }
    }
    const batches = [], skipped = [];
    for (const f of fresh) {
      if (!imp.supported(f)) { skipped.push(f); continue; }
      batches.push(await makeBatch(f, () => drive.downloadBytes(f.id), imp.isGoogleSheet(f) ? () => drive.exportCsv(f.id) : null));
    }
    sync.note = skipped.length ? `${skipped.length} arquivo(s) não lidos (formato não suportado): ${skipped.slice(0, 3).map(f => f.name).join(', ')}` : '';
    if (!batches.length) { store.setCfg('sync', sync); if (!auto) toast(fresh.length ? sync.note : 'Nenhum arquivo novo na pasta ' + folderName); return; }
    if (auto) {
      const n = batches.reduce((a, b) => a + (b.add ? b.add.length : 0), 0);
      if (!n && batches.every(b => !b.error)) { showImportSilently(batches, sync); return; }
      toast(`${batches.length} arquivo${batches.length > 1 ? 's' : ''} novo${batches.length > 1 ? 's' : ''} no Drive${n ? ` · ${n} lançamentos` : ''}`, () => showImport(batches, sync), 'Ver', 15000);
      return;
    }
    showImport(batches, sync);
  } catch (e) { if (!auto) toast(e.message); }
}
// Arquivos sem nada novo (só duplicatas): marca como lidos sem incomodar.
function showImportSilently(batches, sync) {
  tagFat(batches.filter(b => !b.error)); saveSaldo(batches.filter(b => !b.error));
  const files = new Map((sync.files || []).map(f => [f.id, f]));
  for (const b of batches) files.set(b.file.id, { id: b.file.id, name: b.file.name, modifiedTime: b.file.modifiedTime });
  store.setCfg('sync', { ...sync, files: [...files.values()] });
}
// Anota a fatura (vencimento) nos lançamentos do cartão que já existiam e vieram de novo num arquivo.
function tagFat(batches) {
  const upd = [];
  for (const b of batches) for (const t of b.tag || []) {
    const [id, patch] = Array.isArray(t) ? t : [t, { f: b.venc }];
    const x = store.getTx(id); if (!x) continue;
    const add = {}; for (const k in patch) if (!x[k]) add[k] = patch[k];
    if (Object.keys(add).length) { const { id: _, ...r } = x; upd.push([id, { ...r, ...add }]); }
  }
  if (upd.length) store.putMany(upd);
}
// Uma vez por fatura conhecida (cfg.fatura): anota nos lançamentos antigos do cartão (ex.: os migrados) de qual fatura eles são.
function backfillFat() {
  const v = (CFG.fatura || {}).venc;
  if (!v || CFG.fatTag === v || !store.txList().length) return;
  const close = shiftD(v, -7), from = shiftD(v, -40);
  const upd = store.txList().filter(x => x.o === 'cartao' && !x.f && x.src !== 'manual' && x.d >= from && x.d <= close).map(x => { const { id, ...r } = x; return [id, { ...r, f: v }]; });
  if (upd.length) store.putMany(upd);
  store.setCfg('fatTag', v);
}
// Uma vez: TEDs recebidas no seu nome que entraram como "Entre contas" passam a ser salário.
function salaryFix() {
  if (CFG.salMig || !store.txList().length) return;
  const own = (CFG.ownNames || []).map(nrm).filter(Boolean);
  const upd = store.txList().filter(x => x.o === 'conta' && x.t === 't' && x.c === 'Entre contas' && x.src !== 'manual' && /^ted receb/.test(nrm(x.s)) && own.some(n => nrm(x.s).includes(n)))
    .map(x => { const { id, ...r } = x; return [id, { ...r, t: 'r', c: SAL }]; });
  if (upd.length) store.putMany(upd);
  store.setCfg('salMig', 1);
}
function autoCheck() {
  const last = (CFG.sync || {}).lastRun;
  if (last && Date.now() - Date.parse(last) < 20 * 3600 * 1000) return;
  importDrive(true);
}

function showImport(batches, sync) {
  const ok = batches.filter(b => !b.error);
  const add = ok.flatMap(b => b.add), conf = ok.flatMap(b => b.confirm);
  const tipo = { d: '−', r: '+', t: '⇄' };
  const head = (b, i) => {
    if (b.error) return `<div class="ib"><b>${esc(b.file.name)}</b><span class="neg sm">${esc(b.error)}</span>
      ${b.code === 'pdf-password' ? `<div class="acts"><button data-pw="${i}">Digitar a senha do PDF</button></div>` : ''}
      ${b.code === 'map' ? `<div class="acts"><button data-map="${i}">Escolher as colunas</button></div>` : ''}</div>`;
    const auto = b.parsed.card ? 'Cartão' : 'Conta';
    return `<div class="ib"><b>${esc(b.file.name)}</b>
      <span class="mut sm">${b.total} lançamentos · ${b.add.length} novos · ${b.dup.length} já existiam${b.confirm.length ? ` · ${b.confirm.length} previstos confirmados` : ''}${b.card ? ` · compras ${brl(b.sum)}` : ''}</span>
      <div class="ir"><select data-oc="${i}" aria-label="Tipo do arquivo"><option value="">${auto} (auto)</option><option value="conta"${b.opts.card === false ? ' selected' : ''}>Conta</option><option value="cartao"${b.opts.card === true ? ' selected' : ''}>Cartão</option></select>
      <select data-oq="${i}" aria-label="Titular"><option value="">Titular (auto)</option>${WHO().map(w => `<option${b.opts.holder === w ? ' selected' : ''}>${esc(w)}</option>`).join('')}</select></div></div>`;
  };
  openSheet(`<h2 id="shT">Importar extratos</h2>
  ${batches.map(head).join('')}
  ${add.length ? `<div class="imp">${add.slice(0, 300).map(([, x]) => `<div class="nx"><span>${esc(x.s)}<br><small class="mut">${dmy(x.d)} · ${esc(x.c)}${x.o === 'cartao' ? ' · ' + esc(x.q || '') : ''}${x.n ? ' · ' + esc(x.n) : ''}</small></span><b class="num">${tipo[x.t]} ${brl(x.v).replace('R$', '').trim()}</b></div>`).join('')}</div><p class="mut sm">Categorias sugeridas pelo nome; você pode corrigir depois tocando no lançamento. Nada é marcado como de outra pessoa. Se o tipo ou o titular saiu errado, ajuste acima: o app lembra da escolha para os próximos arquivos iguais.</p>` : '<p class="mut">Nenhum lançamento novo.</p>'}
  <div class="acts"><button class="primary" id="impOk">${add.length || conf.length ? `Adicionar ${add.length} lançamento${add.length === 1 ? '' : 's'}` : 'OK'}</button><button id="impNo">Cancelar</button></div>`);
  $('impNo').onclick = closeSheet;
  $('sheet').onchange = e => {
    const el = e.target, i = +(el.dataset.oc ?? el.dataset.oq); const b = batches[i]; if (!b || b.error) return;
    if (el.dataset.oc !== undefined) { if (el.value) b.opts.card = el.value === 'cartao'; else delete b.opts.card; }
    else { if (el.value) b.opts.holder = el.value; else delete b.opts.holder; }
    b.touched = true; calcBatch(b); showImport(batches, sync);
  };
  $('sheet').onclick = async e => {
    const t = e.target.closest('button'); if (!t) return;
    if (t.dataset.pw !== undefined) {
      const i = +t.dataset.pw, b = batches[i];
      const pw = prompt(`Senha do PDF "${b.file.name}" (não fica guardada):`); if (!pw) return;
      batches[i] = await makeBatch(b.file, b.getBytes, b.getCsv, pw); showImport(batches, sync);
    } else if (t.dataset.map !== undefined) {
      const i = +t.dataset.map, b = batches[i];
      openMap(b, async () => { batches[i] = await makeBatch(b.file, b.getBytes, b.getCsv); showImport(batches, sync); }, () => showImport(batches, sync));
    }
  };
  $('impOk').onclick = () => {
    $('sheet').onchange = $('sheet').onclick = null;
    store.putMany(add);
    if (conf.length) store.putMany(conf.map(id => { const x = store.getTx(id); const { id: _, ...b } = x; delete b.p; return [id, b]; }));
    tagFat(ok); saveSaldo(ok);
    const touched = ok.filter(b => b.touched && b.key);
    if (touched.length) { const pr = { ...(CFG.importPrefs || {}) }; for (const b of touched) { if (Object.keys(b.opts).length) pr[b.key] = { ...b.opts }; else delete pr[b.key]; } store.setCfg('importPrefs', pr); }
    if (sync) {
      const files = new Map((sync.files || []).map(f => [f.id, f]));
      for (const b of ok) files.set(b.file.id, { id: b.file.id, name: b.file.name, modifiedTime: b.file.modifiedTime });
      store.setCfg('sync', { ...sync, files: [...files.values()] });
    }
    closeSheet();
    if (add.length) toast(`${add.length} lançamentos importados`, () => store.delMany(add.map(a => a[0])));
  };
}

// Planilha de um banco que o app não reconheceu: a pessoa diz qual coluna é qual; o app guarda e usa nas próximas.
function openMap(b, done, back) {
  const grid = b.grid || [];
  const width = Math.max(1, ...grid.slice(0, 40).map(r => r.length));
  const g = b.guess || {};
  let hdr = g.hdr >= 0 ? g.hdr : -1;
  const letter = i => String.fromCharCode(65 + (i % 26)) + (i >= 26 ? Math.floor(i / 26) : '');
  const cell = c => typeof c === 'number' ? String(c) : String(c ?? '');
  const opts = (sel, opt) => `${opt ? '<option value="-1">—</option>' : ''}${[...Array(width).keys()].map(i => `<option value="${i}"${sel === i ? ' selected' : ''}>${letter(i)}${hdr >= 0 && cell(grid[hdr][i]).trim() ? ' · ' + esc(cell(grid[hdr][i]).slice(0, 24)) : ''}</option>`).join('')}`;
  const draw = () => {
    const body = grid.slice(hdr + 1, hdr + 6);
    openSheet(`<h2 id="shT">Colunas de ${esc(b.file.name)}</h2>
    <p class="mut sm">Diga onde estão a data, a descrição e o valor. O app guarda essa escolha e lê sozinho os próximos arquivos com o mesmo formato.</p>
    <div class="map">
      <label>Linha do cabeçalho<select id="mH"><option value="-1">Sem cabeçalho</option>${grid.slice(0, 40).map((r, i) => `<option value="${i}"${i === hdr ? ' selected' : ''}>${i + 1}: ${esc(r.map(cell).filter(Boolean).join(' · ').slice(0, 50))}</option>`).join('')}</select></label>
      <label>Data<select id="mD">${opts(g.d ?? -1, true)}</select></label>
      <label>Descrição<select id="mS">${opts((g.s || [])[0] ?? -1, true)}</select></label>
      <label>Valor<select id="mV">${opts(g.v ?? -1, true)}</select></label>
      <label>ou Débito (saídas)<select id="mDb">${opts(g.deb ?? -1, true)}</select></label>
      <label>e Crédito (entradas)<select id="mCr">${opts(g.cre ?? -1, true)}</select></label>
      <label>Titular (opcional)<select id="mQ">${opts(g.q ?? -1, true)}</select></label>
      <label class="chk"><input type="checkbox" id="mC"${g.card ? ' checked' : ''}> É fatura de cartão de crédito</label>
    </div>
    <div class="imp"><table class="pv">${body.map(r => `<tr>${[...Array(width).keys()].map(i => `<td><small class="mut">${letter(i)}</small> ${esc(cell(r[i]).slice(0, 30))}</td>`).join('')}</tr>`).join('')}</table></div>
    <div class="acts"><button class="primary" id="mOk">Usar estas colunas</button><button id="mNo">Voltar</button></div>`);
    $('mH').onchange = () => { hdr = +$('mH').value; draw(); };
    $('mNo').onclick = back;
    $('mOk').onclick = () => {
      const v = id => +$(id).value;
      const L = { hdr, d: v('mD'), s: v('mS') >= 0 ? [v('mS')] : [], v: v('mV'), deb: v('mDb'), cre: v('mCr'), q: v('mQ'), parc: -1, id: -1, type: -1, card: $('mC').checked };
      if (L.d < 0 || (L.v < 0 && L.deb < 0 && L.cre < 0)) { toast('Escolha ao menos a data e o valor'); return; }
      L.sig = imp.sigOf(grid, hdr);
      const list = (CFG.layouts || []).filter(x => x.sig !== L.sig);
      store.setCfg('layouts', [...list, L]);
      done();
    };
  };
  draw();
}

// ---------- seleção múltipla ----------
function endSel() { SEL = null; $('selbar').hidden = true; $('selB').textContent = 'Selecionar'; document.body.classList.remove('selecting'); render(); }
$('selB').onclick = () => { if (SEL) return endSel(); SEL = new Set(); $('selbar').hidden = false; $('selN').textContent = '0'; $('selB').textContent = 'Concluir'; document.body.classList.add('selecting'); render(); };
$('selX').onclick = endSel;
function setTerc(ids, name) {
  const upd = ids.map(id => TX.find(t => t.id === id)).filter(x => x && x.t === 'd').map(x => { const { id, _t, _r, ...b } = x; return [id, { ...b, terc: name }]; });
  store.putMany(upd); toast(upd.length + (upd.length === 1 ? ' lançamento atualizado' : ' lançamentos atualizados'));
}
$('selA').onclick = () => { const n = $('selT').value.trim(); if (!n) { $('selT').focus(); return; } if (!SEL.size) return toast('Toque nos lançamentos para selecionar'); const ids = [...SEL]; endSel(); setTerc(ids, n); };
$('selM').onclick = () => { if (!SEL.size) return toast('Toque nos lançamentos para selecionar'); const ids = [...SEL]; endSel(); setTerc(ids, ''); };

// ---------- toast ----------
let tT = null, tU = null;
function toast(msg, undo, label = 'Desfazer', ms) { $('toastT').textContent = msg; tU = undo || null; $('toastU').textContent = label; $('toastU').hidden = !undo; $('toast').hidden = false; clearTimeout(tT); tT = setTimeout(() => { $('toast').hidden = true; tU = null; }, ms || (undo ? 6000 : 3000)); }
$('toastU').addEventListener('click', () => { $('toast').hidden = true; const u = tU; tU = null; if (u) u(); });

// ---------- eventos ----------
$('mPrev').onclick = () => { M = shiftM(M, -1); F.day = ''; showN = 150; render(); };
$('mNext').onclick = () => { M = shiftM(M, 1); F.day = ''; showN = 150; render(); };
$('days').addEventListener('click', e => { const b = e.target.closest('button'); if (!b) return; F.day = b.dataset.d; F.kind = ''; setTab('lanc'); });
$('cats').addEventListener('click', e => { const b = e.target.closest('.cat'); if (!b) return; F.c = b.dataset.c; F.kind = 'mine'; setTab('lanc'); });
$('cards').addEventListener('click', e => { const b = e.target.closest('.cat'); if (!b) return; F = { ...F, o: 'cartao', w: b.dataset.card, kind: '', c: '', day: '', ter: '', fat: false }; setTab('lanc'); });
$('qCard').addEventListener('click', e => { const b = e.target.closest('.chip'); if (!b) return; F.o = b.dataset.co; F.w = b.dataset.cw; showN = 150; render(); });
$('qFat').addEventListener('click', e => { const b = e.target.closest('button'); if (!b) return; F.fat = b.dataset.fat === '1'; local.set('fat', F.fat); showN = 150; render(); });
$('budB').onclick = openBudgets;
$('setB').onclick = openSettings;
$('qQ').addEventListener('input', () => { F.q = $('qQ').value; showN = 150; render(); });
$('qChips').addEventListener('click', e => { const b = e.target.closest('.chip'); if (!b) return; if (b.dataset.clr) F[b.dataset.clr] = ''; else F.kind = b.dataset.kind; showN = 150; render(); });
$('syncSt').onclick = async () => {
  const st = store.status.state;
  if (st === 'local') return openSettings();
  if (st === 'auth' || st === 'off') { if (!(await ensureDrive())) return; }
  try { await store.sync(); } catch (e) {}
};
document.addEventListener('click', e => {
  const t = e.target.closest('button'); if (!t) return;
  if (t.id === 'moreB') { showN += 150; render(); }
  else if (t.id === 'salB') askSaldo();
  else if (t.dataset.cr) {
    const x = store.getTx(t.dataset.cr); if (!x) return;
    const { id, ...b } = x, before = { ...b };
    store.putMany([[id, { ...b, c: RB, terc: t.dataset.cn }]]);
    toast(`Pix de ${brl(x.v)} contado como reembolso de ${t.dataset.cn}`, () => store.putMany([[id, before]]));
  }
  else if (t.dataset.rr) removeRule(t.dataset.rr);
  else if (t.dataset.tf) { F = { ...F, ter: t.dataset.tf, c: '', kind: '', day: '' }; setTab('lanc'); }
  else if (t.dataset.rb) openAdd({ t: 'r', c: RB, terc: t.dataset.rb, v: t.dataset.v.replace('.', ','), s: 'Reembolso ' + t.dataset.rb, o: 'conta' });
});
$('list').addEventListener('click', e => {
  const b = e.target.closest('.tx'); if (!b) return; const id = b.dataset.id;
  if (SEL) { const x = TX.find(t => t.id === id); if (!x || x.t !== 'd') return; SEL.has(id) ? SEL.delete(id) : SEL.add(id); $('selN').textContent = SEL.size + ' sel.'; render(); return; }
  openEdit(id);
});
$('csvB').onclick = async () => {
  const rows = [['data', 'descricao', 'categoria', 'valor', 'tipo', 'origem', 'titular', 'de_outra_pessoa', 'previsto', 'obs']];
  for (const x of [...TX].sort((a, b) => a.d < b.d ? -1 : 1)) rows.push([x.d, x.s, x.c, x.v.toFixed(2).replace('.', ','), { d: 'despesa', r: 'receita', t: 'transferencia' }[x.t], ORIG[x.o] || x.o, x.q || '', x._t || '', x.p ? 'sim' : '', x.n || '']);
  const csv = rows.map(r => r.map(c => /[;"\n]/.test(c) ? '"' + String(c).replace(/"/g, '""') + '"' : c).join(';')).join('\n');
  try { await navigator.clipboard.writeText(csv); toast('CSV copiado (' + (rows.length - 1) + ' linhas)'); } catch (e) { toast('Não foi possível copiar'); }
};

// ---------- início ----------
applyTheme();
store.load();
store.onChange(refresh);
setTab(TAB);
refresh();
const syncThenCheck = () => store.sync().then(() => { backfillFat(); salaryFix(); autoCheck(); }).catch(() => {});
syncThenCheck();
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') { refresh(); syncThenCheck(); } });
window.addEventListener('online', () => store.sync().catch(() => {}));
setInterval(() => { if (document.visibilityState === 'visible') store.sync().catch(() => {}); }, 5 * 60 * 1000);
if ('serviceWorker' in navigator && location.protocol !== 'file:') navigator.serviceWorker.register('sw.js').catch(() => {});
