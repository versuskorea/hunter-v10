// api/_antlive.js — 앤트로픽 적립식·미래 성장 바구니의 계좌2(메리츠) 실제 주문 · 밑줄 파일은 라우트가 아님
//
// ANTVT_MODE=LIVE 일 때만 쓰인다. LIVE 장부는 ANTVT_LIVE_BOOKS (기본 "basket,dca"). 거치식은 항상 가상.
//   · 매일 15:40 ET 판단 → 장부별 주문을 종목마다 합쳐서 LOC(장마감 지정가)로 낸다.
//     매수 지정가 = 현재가 × (1 + ANTVT_SLIP), 매도 = × (1 − ANTVT_SLIP). ANTVT_SLIP 기본 0.02
//     → 종가가 지정가 안이면 종가로 체결, 밖이면 체결 안 됨.
//   · 다음 판단 때 계좌 보유 수량으로 체결 여부를 확인:
//       체결 → 장부 가격을 그날 종가로 고침 / 미체결 → 장부에서 그 매매를 되돌림 / 수량이 안 맞으면 알림만.
//   · 현금이 모자라거나 주문이 거부되면 그 종목 매매를 장부에서 바로 되돌린다.
//   · 계좌2 돌파 봇은 reservedCash() 만큼을 계좌 현금에서 빼고 쓴다 (장부 현금은 건드리지 않음).
// 상태: GitHub 변수 ANTVT_LIVE_STATE {date, orders:[{sym, side, q, lim, no, allocs:[{bk, dq, p}]}], exch:{}}
// 토큰: 계좌2 돌파 봇과 같은 칸(BO_TOKEN)을 같이 쓴다.
import crypto from 'node:crypto';
import * as M from './_meritz.js';

const num = (v, d) => (v === undefined || v === '' || isNaN(Number(v)) ? d : Number(v));

export function liveBooks(vars) {
  if (String(vars.ANTVT_MODE || 'PAPER').trim().toUpperCase() !== 'LIVE') return [];
  return String(vars.ANTVT_LIVE_BOOKS || 'basket,dca').split(',').map(x => x.trim()).filter(x => x === 'basket' || x === 'dca');
}

// 계좌2 현금 중 장부 몫 (돌파 봇이 쓰면 안 되는 돈)
export function reservedCash(vars) {
  const lb = liveBooks(vars); let r = 0;
  try {
    if (lb.includes('dca')) { const st = JSON.parse(vars.ANTVT_STATE || '{}'); r += Math.max(0, Number(st?.books?.dca?.cash) || 0); }
  } catch { /* 무시 */ }
  try {
    if (lb.includes('basket')) { const b = JSON.parse(vars.BASKET_STATE || '{}'); for (const s of Object.values(b.slots || {})) r += Math.max(0, Number(s.cash) || 0); }
  } catch { /* 무시 */ }
  return r;
}

export function loadLive(vars) {
  let L = {}; try { L = JSON.parse(vars.ANTVT_LIVE_STATE || '{}'); } catch { L = {}; }
  L.orders ||= []; L.exch ||= {}; L.log ||= [];
  return L;
}

// ── 메리츠 계좌2 연결 (돌파 봇과 같은 토큰 칸) ──
const KEY = () => crypto.createHash('sha256').update('bo-token:' + (process.env.CRON_SECRET || '')).digest();
function seal(obj) {
  const iv = crypto.randomBytes(12); const c = crypto.createCipheriv('aes-256-gcm', KEY(), iv);
  const enc = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final()]);
  return [iv, c.getAuthTag(), enc].map(b => b.toString('base64')).join('.');
}
function open_(s) {
  try {
    const [iv, tag, enc] = String(s).split('.').map(x => Buffer.from(x, 'base64'));
    const d = crypto.createDecipheriv('aes-256-gcm', KEY(), iv); d.setAuthTag(tag);
    return JSON.parse(Buffer.concat([d.update(enc), d.final()]).toString('utf8'));
  } catch { return null; }
}
export function liveBroker(vars, saveVar) {
  if (!process.env.MERITZ2_APP_KEY || !process.env.MERITZ2_APP_SECRET) throw new Error('MERITZ2_APP_KEY/SECRET 없음');
  process.env.MERITZ_APP_KEY = process.env.MERITZ2_APP_KEY;          // 이 함수 파일 안에서만 계좌2 키
  process.env.MERITZ_APP_SECRET = process.env.MERITZ2_APP_SECRET;
  let MEM = null;
  const ensure = async (force) => {
    if (!force && MEM && MEM.exp > Date.now()) return MEM;
    if (!force && vars.BO_TOKEN) { const c = open_(vars.BO_TOKEN); if (c && c.exp > Date.now()) return (MEM = c); }
    MEM = await M.issueToken();
    try { await saveVar('BO_TOKEN', seal(MEM)); } catch { /* 무시 */ }
    return MEM;
  };
  const w = fn => async (...a) => {
    try { return await fn(await ensure(false), ...a); }
    catch (e) {
      if (e.code !== 'TOKEN_DEAD') throw e;
      try { return await fn(await ensure(true), ...a); }
      catch (e2) {
        if (e2.code !== 'TOKEN_DEAD') throw e2;
        await new Promise(r => setTimeout(r, 3000));
        return fn(await ensure(true), ...a);
      }
    }
  };
  return {
    price: w((t, s) => M.price(t, s, 'regular')),
    holdings: w(t => M.holdings(t)),
    cash: w(t => M.cashUSD(t)),
    order: w((t, side, s, q, k, p) => M.order(t, side, s, q, k, p)),
  };
}

// 종목의 메리츠 시장 코드 찾기 (나스닥 → 아멕스(NYSE Arca) → 뉴욕 순으로 시세가 나오는 곳)
async function ensureExch(broker, L, sym) {
  if (L.exch[sym]) { M.SYMBOL_EXCH[sym] = L.exch[sym]; return L.exch[sym]; }
  for (const code of ['OQ', 'AX', 'NY']) {
    M.SYMBOL_EXCH[sym] = code;
    try { const p = await broker.price(sym); if (p > 0) { L.exch[sym] = code; return code; } } catch (e) { if (e.code === 'TOKEN_DEAD') throw e; }
  }
  delete M.SYMBOL_EXCH[sym];
  throw new Error(`${sym} 메리츠 시장 코드 못 찾음 (나스닥·아멕스·뉴욕 아님)`);
}

// bk 키 → 장부 칸. 'dca' 또는 'basket:<본주>'
function slotOf(key, st, bk) {
  if (key === 'dca') return st.books.dca;
  if (key.startsWith('basket:')) return bk.slots[key.slice(7)];
  return null;
}
function undoAlloc(a, date, st, bk) {
  const s = slotOf(a.bk, st, bk); if (!s) return;
  s.qty -= a.dq; s.cash += a.dq * a.p;
  if (a.bk === 'dca') { const i = s.trades.map(t => t.d).lastIndexOf(date); if (i >= 0) s.trades.splice(i, 1); }
  else { const u = a.bk.slice(7); for (let i = bk.trades.length - 1; i >= 0; i--) if (bk.trades[i].d === date && bk.trades[i].u === u) { bk.trades.splice(i, 1); break; } }
}
function fixPrice(a, date, close, st, bk) {
  const s = slotOf(a.bk, st, bk); if (!s) return;
  s.cash -= a.dq * (close - a.p);
  const list = a.bk === 'dca' ? s.trades : bk.trades, u = a.bk.slice(7);
  for (let i = list.length - 1; i >= 0; i--) if (list[i].d === date && (a.bk === 'dca' || list[i].u === u)) { list[i].p = close; list[i].filled = true; break; }
}
function expected(lb, st, bk) {        // LIVE 장부 기준 종목별 보유 수량
  const E = {};
  if (lb.includes('dca')) { const b = st.books.dca, sym = b.sym || 'ANTO'; E[sym] = (E[sym] || 0) + (b.qty || 0); }
  if (lb.includes('basket')) for (const s of Object.values(bk.slots)) E[s.sym] = (E[s.sym] || 0) + (s.qty || 0);
  return E;
}

// 1) 지난 주문 체결 확인 → 장부 고치기. closeOf(sym, date) → 종가
export async function reconcile({ L, lb, st, bk, hold, closeOf, msgs }) {
  if (!L.date || !L.orders.length) return;
  const E = expected(lb, st, bk);
  for (const o of L.orders) {
    if (o.done) continue;
    const net = o.allocs.reduce((a, x) => a + x.dq, 0);
    const A = (hold[o.sym] && hold[o.sym].qty) || 0, Ex = E[o.sym] || 0;
    if (A === Ex) {
      let c = null; try { c = await closeOf(o.sym, L.date); } catch { /* 종가 못 받으면 가격 그대로 */ }
      if (c > 0) for (const a of o.allocs) fixPrice(a, L.date, c, st, bk);
      msgs.push(`✅ 계좌2 ${o.sym} ${o.side === 'BUY' ? '매수' : '매도'} ${o.q}주 체결${c > 0 ? ` @${c.toFixed(2)}` : ''}`);
      o.done = 'filled';
    } else if (A === Ex - net) {
      for (const a of o.allocs) undoAlloc(a, L.date, st, bk);
      E[o.sym] = Ex - net;
      msgs.push(`↩️ 계좌2 ${o.sym} LOC 미체결 (지정가 ${o.lim}) → 장부에서 되돌림`);
      o.done = 'unfilled';
    } else {
      msgs.push(`⚠️ 계좌2 ${o.sym} 수량이 안 맞아요: 계좌 ${A}주 / 장부 ${Ex}주 → 확인 필요`);
      o.done = 'mismatch';
    }
  }
}

// 2) 오늘 장부 매매(allocs)를 종목별로 합쳐 LOC 주문. 못 낸 종목은 장부에서 되돌림
export async function placeOrders({ L, date, allocs, pxOf, broker, hold, cash, st, bk, slip, msgs }) {
  const by = {};
  for (const a of allocs) (by[a.sym] ||= []).push(a);
  L.orders = []; L.date = date;
  let room = cash;
  // 매도 먼저 처리 (현금은 체결 후에 생기므로 매수 여력에는 안 넣음)
  const syms = Object.keys(by).sort((x, y) => by[x].reduce((a, b) => a + b.dq, 0) - by[y].reduce((a, b) => a + b.dq, 0));
  for (const sym of syms) {
    const list = by[sym], net = list.reduce((a, x) => a + x.dq, 0);
    if (net === 0) continue;                        // 장부끼리 주고받음 → 주문 없음
    const side = net > 0 ? 'BUY' : 'SELL', q = Math.abs(net), px = pxOf(sym);
    const lim = Math.round(px * (side === 'BUY' ? 1 + slip : 1 - slip) * 100) / 100;
    const back = why => { for (const a of list) undoAlloc(a, date, st, bk); msgs.push(`⚠️ 계좌2 ${sym} ${side === 'BUY' ? '매수' : '매도'} ${q}주 못 냄: ${why} → 장부에서 되돌림`); };
    try {
      if (side === 'SELL') {
        const have = (hold[sym] && (hold[sym].sellable || hold[sym].qty)) || 0;
        if (have < q) { back(`매도 가능 ${have}주`); continue; }
      } else if (q * lim > room + 0.01) { back(`현금 부족 ($${room.toFixed(2)} < $${(q * lim).toFixed(2)})`); continue; }
      await ensureExch(broker, L, sym);
      const r = await broker.order(side, sym, q, 'LOC', lim);
      if (side === 'BUY') room -= q * lim;
      L.orders.push({ sym, side, q, lim, no: r.no, allocs: list.map(a => ({ bk: a.bk, dq: a.dq, p: a.p })) });
      msgs.push(`📤 계좌2 ${sym} ${side === 'BUY' ? '매수' : '매도'} ${q}주 LOC ${lim}`);
    } catch (e) { back(e.message.slice(0, 120)); }
  }
}
