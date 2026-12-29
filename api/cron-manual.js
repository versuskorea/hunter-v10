// api/cron-manual.js — 조건 지정가 매수·매도 봇 = 손 주문 (Vercel Cron 1분마다) · 12/22 웅덩이(PIT·PEAK)는 빼고 되살림
//
// GitHub Variables (sniper-bot 저장소)
//   MANUAL            규칙 (형식은 _manual_core.js 맨 위)
//   MANUAL_MODE       OFF | PAPER | LIVE   (없으면 PAPER = 모의, 주문 안 냄)
//   MANUAL_CASH_FLOOR 매수 후에도 남겨둘 달러 (스나이퍼 몫 보호). 없으면 0
//   MANUAL_SLIP       지정가 여유폭 (기본 0.005 = 0.5%)
//   MANUAL_STOP_SLIP  손절·트레일·만기 매도 지정가를 현재가보다 얼마나 낮게 (기본 0.02 = 2%, 바로 체결용)
//   MANUAL_WAIT_MIN   지정가 미체결 시 취소까지 분 (기본 2)
//   MANUAL_SESSIONS   돌릴 구간 (기본 day,pre,regular,after)
//   MANUAL_RSI        RSI 공식 WILDER (기본, 백테스트) | SMA (메리츠 앱 차트와 같음)
//   MANUAL_STOP_TIGHT 손절 지정가를 손절가보다 얼마나 낮게 (기본 0.002 = 0.2%)
//   MANUAL_MIN_STOPW  웅덩이 손절폭(매수가→저점)이 이보다 좁으면 건너뜀 (기본 0.01 = 1%, 0 이면 끔)
//   MANUAL_FAST_SEC   보유 중 손절가 확인 간격 초 (기본 2, 0 이면 1분마다만)
//   MANUAL_STATE      봇이 쓰는 상태 (건드리지 않기)
//   MANUAL_TICKS      RSI 웅덩이용 1분 시세 기록 (봇이 씀, 건드리지 않기)
//                     주간·프리·정규·애프터 메리츠 현재가를 1분마다 쌓아 끊김 없는 분봉을 만든다.
//                     야후 분봉엔 주간거래가 없어 주말·주간 하락이 봉 하나로 뭉쳐 가짜 웅덩이가 생겼다 (11/16)
// Vercel 환경변수: CRON_SECRET, GH_TOKEN(Variables 읽기·쓰기), MERITZ_APP_KEY, MERITZ_APP_SECRET, TG_TOKEN, TG_CHAT
import crypto from 'node:crypto';
import * as M from './_meritz.js';
import * as V from './_ghvars.js';
import { pushAll } from './_push.js';
import { parseRules, clock, decide, pitSignal, trendOf, levels, nextWeekday, barTime, MIN_BARS, RSI_MODE, peakSignal, tick } from './_manual_core.js';

function safeEq(a, b) {
  a = String(a || ''); b = String(b || '');
  let d = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) d |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return d === 0;
}

async function tg(text) {
  try { await pushAll(text); } catch { /* 앱 알림 실패는 무시 */ }
  const t = process.env.TG_TOKEN, c = process.env.TG_CHAT;
  if (!t || !c) return;
  try {
    await fetch(`https://api.telegram.org/bot${t}/sendMessage`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: c, text: text.slice(0, 3900) }),
    });
  } catch { /* 알림 실패는 무시 */ }
}

const num = (v, d) => (v === undefined || v === '' || isNaN(Number(v)) ? d : Number(v));
const fmt = n => Number(n).toLocaleString('en-US', { maximumFractionDigits: 2 });

// ── 1분 시세 기록 → 분봉 ─────────────────────────────────
// 주간거래 봉 보관 (MANUAL_DAYBARS): MANUAL_TICKS 는 7.5시간치라 늦게 보면 주간거래 앞부분이 빠져 차트에 빈칸 → 주간거래 봉만 따로 5분마다 보관
const DAY_KEEP_CHARS = 40000;   // GitHub 변수 한도(48KB) 안 — 넘으면 오래된 봉부터 버림 (대략 하루 반치)
// 주간거래 + 프리장 마지막 30분(9:00~9:30 ET): 야후 분봉에 SOXL 9:15~9:29 가 자주 비어 차트가 개장 직전에 끊김 → 봇 기록으로 채움
const isDayMin = m => { const c = clock(new Date(m * 60000 + 30000)); return c.session === 'day' || (c.session === 'pre' && c.et.min >= 540); };
async function archiveDay(T, vars, saveVar) {
  let A = {}; try { A = unpackTicks(JSON.parse(vars.MANUAL_DAYBARS || '{}')); } catch { A = {}; }
  let dirty = false;
  for (const [sym, arr] of Object.entries(T)) {
    const a = A[sym] || [], map = new Map(a.map(x => [x[0], x]));
    const last = a.length ? a[a.length - 1][0] : 0;
    let ch = false;
    for (const row of arr) {
      if (row[0] < last - 30 || !isDayMin(row[0])) continue;   // 이미 보관한 구간은 건너뜀 (최근 30분은 봉이 고쳐질 수 있어 다시 봄)
      const old = map.get(row[0]);
      if (!old || (row.length >= old.length && old.join() !== row.join())) { map.set(row[0], row); ch = true; }
    }
    if (ch) { A[sym] = [...map.values()].sort((x, y) => x[0] - y[0]); dirty = true; }
  }
  if (!dirty) return;
  let s = JSON.stringify(packTicks(A));
  while (s.length > DAY_KEEP_CHARS) { for (const k of Object.keys(A)) A[k].splice(0, 30); s = JSON.stringify(packTicks(A)); }
  await saveVar('MANUAL_DAYBARS', s);
}
const TICK_KEEP_MIN = 450;            // 7.5시간치 (3분봉 150개). 종목 2개여도 GitHub 변수 한도(48KB) 안
const KST_ID = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
function kstIdOf(ms) {
  const o = {}; for (const p of KST_ID.formatToParts(new Date(ms))) o[p.type] = p.value;
  return `${o.year}${o.month}${o.day}${String(Number(o.hour) % 24).padStart(2, '0')}${o.minute}00`;
}
// ticks: 오래된 → 최신. [분, 가격] (매분 현재가) 또는 [분, 시, 고, 저, 종] (메리츠 실제 1분봉). 진행 중인 봉은 버린다
export function tickBars(ticks, sec, nowMs) {
  const step = sec / 60, out = [];
  const nowB = Math.floor(nowMs / 60000 / step);
  for (const t of ticks) {
    const m = t[0], o = t.length > 2 ? t[1] : t[1], h = t.length > 2 ? t[2] : t[1], l = t.length > 2 ? t[3] : t[1], c = t.length > 2 ? t[4] : t[1];
    const b = Math.floor(m / step);
    if (b >= nowB) break;
    const last = out[out.length - 1];
    if (last && last.b === b) { last.h = Math.max(last.h, h); last.l = Math.min(last.l, l); last.c = c; }
    else out.push({ b, id: kstIdOf(b * step * 60000), o, h, l, c });
  }
  return out.map(({ b, ...x }) => x);
}
// 저장은 작게: 분은 기준값과의 차이, 가격은 소수 둘째 자리 → 종목 2개 7.5시간치가 30KB 안팎
const r2 = x => Math.round(x * 100) / 100;
export function packTicks(T) {
  let b = Infinity; for (const a of Object.values(T)) if (a.length) b = Math.min(b, a[0][0]);
  if (!isFinite(b)) return { v: 2, b: 0, S: {} };
  const S = {}; for (const [k, a] of Object.entries(T)) S[k] = a.map(t => [t[0] - b, ...t.slice(1).map(r2)]);
  return { v: 2, b, S };
}
export function unpackTicks(J) {
  if (!J || J.v !== 2) return J && !J.v ? J : {};          // 옛 형식(그대로 배열)도 읽는다
  const T = {}; for (const [k, a] of Object.entries(J.S || {})) T[k] = a.map(t => [t[0] + J.b, ...t.slice(1)]);
  return T;
}
// 야후 분봉에서 30분 넘게 빈 곳(주간거래·주말)이 있으면 그 앞은 버린다 → 봉이 모자라면 판단 보류
export function cutGaps(bars, sec) {
  let from = 0;
  for (let i = 1; i < bars.length; i++) {
    const gap = (barTime(bars[i].id) - barTime(bars[i - 1].id)) / 60000;
    if (gap > Math.max(30, 3 * sec / 60)) from = i;
  }
  return bars.slice(from);
}

// 테스트에서 브로커·저장소를 갈아끼울 수 있게 분리
export async function runOnce({ vars, broker, now = new Date(), notify = tg, saveVar, quick = false }) {
  const log = [];
  const say = [];
  const mode = String(vars.MANUAL_MODE || 'PAPER').toUpperCase();
  if (mode === 'OFF') return { log: ['OFF'] };
  const paper = mode !== 'LIVE';
  const tag = paper ? '[모의] ' : '';
  const clk = clock(now);
  const slip = num(vars.MANUAL_SLIP, 0.005);
  const stopSlip = num(vars.MANUAL_STOP_SLIP, 0.02);
  const stopTight = num(vars.MANUAL_STOP_TIGHT, 0.002);   // 손절 지정가 = 손절가 −0.2%
  const minStopW = num(vars.MANUAL_MIN_STOPW, 0.01);      // 웅덩이 손절폭이 이보다 좁으면 건너뜀 (0 이면 끔)
  // 장 전환 구간(주간거래→프리장, 미국시간 04:00 = 한국 18:00·서머타임 17:00) 앞뒤엔 새로 사지 않음. 형식 'HH:MM-HH:MM' (미국 동부시간), 0 이면 끔
  const blackTxt = String(vars.MANUAL_BLACKOUT ?? '').trim();   // 23시간 거래라 장 전환 매수 금지 끔 (12/15)
  const blackout = (() => { const mm = blackTxt.match(/^(\d{1,2}):(\d{2})-(\d{1,2}):(\d{2})$/); if (!mm) return false; const a = +mm[1] * 60 + +mm[2], b = +mm[3] * 60 + +mm[4], t = clk.et.min; return a <= b ? (t >= a && t < b) : (t >= a || t < b); })();
  const fastSec = num(vars.MANUAL_FAST_SEC, 2);            // 보유 중 손절 확인 간격(초), 0 이면 끔
  const waitMs = num(vars.MANUAL_WAIT_MIN, 2) * 60000;
  const floor = num(vars.MANUAL_CASH_FLOOR, 0);
  const sessions = String(vars.MANUAL_SESSIONS || 'day,pre,regular,after').split(',').map(s => s.trim());
  RSI_MODE.kind = String(vars.MANUAL_RSI || 'WILDER').trim().toUpperCase() === 'SMA' ? 'SMA' : 'WILDER';
  const year = Number(clk.et.date.slice(0, 4));
  const parsed = parseRules(vars.MANUAL, year);
  const errors = parsed.errors;
  const rules = parsed.rules;

  let S = {};
  try { S = JSON.parse(vars.MANUAL_STATE || '{}'); } catch { S = {}; }
  // 12/24 일별 실적 (체결 기록은 80건만 남아서 따로 누적) — 처음엔 남아 있는 체결로 채움
  const addDaily = (d, qty, px, ref) => { if (!(ref > 0)) return; const x = ((S.daily ||= {})[d] ||= { n: 0, w: 0, pnl: 0, cost: 0 }); const p = qty * (px - ref); x.n++; if (p > 0) x.w++; x.pnl = Math.round((x.pnl + p) * 100) / 100; x.cost = Math.round((x.cost + qty * ref) * 100) / 100; const ks = Object.keys(S.daily).sort(); while (ks.length > 400) delete S.daily[ks.shift()]; };
  if (!S.daily) { S.daily = {}; for (const x of S.trades || []) if (x.d && x.ref) addDaily(x.d, x.qty, x.px, x.ref); }
  S.rules = S.rules || {};
  S.errs = S.errs || '';
  const errText = errors.join('\n');
  if (errText && errText !== S.errs) say.push(`⚠️ MANUAL 규칙 오류\n${errText}`);
  S.errs = errText;
  // 모드가 바뀌면(PAPER↔LIVE) 이전 모드의 진행 상태는 버린다. 모의로 '산' 수량을 실계좌에서 팔지 않게
  if (S.mode && S.mode !== mode) {
    for (const [k, st] of Object.entries(S.rules)) if (!(st.ord && !st.ord.paper)) delete S.rules[k];
    say.push(`ℹ️ 모드 ${S.mode} → ${mode}: 규칙 진행 상태 초기화`);
  }
  S.mode = mode;

  const keys = new Set(rules.map(r => r.key));
  // 꺼둔 줄(# …)은 멈춤: 기록을 지우지 않고 그대로 둔다 → 다시 켜면 이어서 (12/15)
  const paused = new Set(String(vars.MANUAL || '').split('\n').map(l => l.trim()).filter(l => /^#/.test(l)).map(l => l.replace(/^#\s*/, '').replace(/#.*/, '').trim().replace(/\s+/g, ' ')).filter(Boolean));
  // 줄을 넣거나 지우면 텔레그램으로 확인
  const seenBefore = new Set(S.seen || Object.keys(S.rules));
  for (const r of rules) if (!seenBefore.has(r.key)) say.push(`📝 등록: ${r.key}\n   → ${r.side === 'SELL' ? '보유분 감시 시작' : r.pit ? `${r.pit.sec / 60}분 RSI ${r.pit.depth} 아래로 빠졌다가 30 위로 올라오면 매수` : '조건 대기'}`);
  for (const k of seenBefore) if (!keys.has(k)) say.push(`🗑 삭제: ${k}`);
  S.seen = [...keys];
  // 끝난 1회용 줄(REPEAT 없음)은 목록(MANUAL)에서 자동으로 지운다
  {
    const drop = new Set(rules.filter(r => !r.repeat && ['done', 'expired'].includes((S.rules[r.key] || {}).st) && !(S.rules[r.key] || {}).ord).map(r => r.key));
    if (drop.size) {
      const norm = l => l.replace(/#.*/, '').trim().replace(/\s+/g, ' ');
      const kept = String(vars.MANUAL || '').split(/\r?\n/).filter(l => !drop.has(norm(l)));
      try {
        await saveVar('MANUAL', kept.join('\n').trim() || '#');
        for (const k of drop) { delete S.rules[k]; keys.delete(k); }
        for (let i = rules.length - 1; i >= 0; i--) if (drop.has(rules[i].key)) rules.splice(i, 1);
        S.seen = [...keys];
        say.push(`🧹 끝난 줄 자동 삭제\n${[...drop].join('\n')}`);
      } catch (e) { log.push(`끝난 줄 삭제 실패 ${e.message}`); }
    }
  }
  const open = Object.entries(S.rules).filter(([, st]) => st.ord);
  const tickOn = clk.session !== 'closed' && sessions.includes(clk.session);   // 줄이 없거나 다 꺼져 있어도 장중엔 SOXL 1분봉을 계속 기록 (차트 빈칸 방지)
  if (!rules.length && !open.length && !tickOn) {
    if (Object.keys(S.rules).length || say.length) { S.rules = {}; await saveVar('MANUAL_STATE', JSON.stringify(S)); }
    if (say.length) await notify(say.join('\n\n'));
    return { log: ['규칙 없음'] };
  }

  // 할 일 없으면 저장도 안 하고 끝 (장 닫힘 또는 모든 규칙 끝남)
  const live = rules.some(r => r.repeat || !['done', 'error', 'expired'].includes((S.rules[r.key] || {}).st));
  const sessionOk = clk.session !== 'closed' && sessions.includes(clk.session);
  if (!open.length && (!live || !sessionOk) && !tickOn) {
    if (say.length) { await saveVar('MANUAL_STATE', JSON.stringify(S)); await notify(say.join('\n\n')); }
    return { log: [live ? `장 닫힘 (${clk.session})` : '모든 규칙 끝남'] };
  }

  // 겹쳐 돌지 않게 50초 잠금
  if (S.lock && now.getTime() - S.lock < 50000) return { log: ['잠금 중'] };
  S.lock = now.getTime();
  await saveVar('MANUAL_STATE', JSON.stringify(S));

  const sessionOn = sessionOk;
  let extraDelta = 0;
  const pxCache = {};
  const getPx = async sym => (pxCache[sym] ??= await broker.price(sym, clk.session));
  let todays = null;
  const getToday = async () => (todays ??= await broker.ordersToday());
  let hold = null;
  const getHold = async () => (hold ??= await broker.holdings());
  const candleCache = {}, dayCache = {};
  let T = {}; try { T = unpackTicks(JSON.parse(vars.MANUAL_TICKS || '{}')); } catch { T = {}; }
  let ticksDirty = false;
  // RTH 규칙: 야후 분봉 중 정규장 봉만 (백테스트와 같음)
  // 그 외: 직접 쌓은 1분 시세로 만든 분봉 → 100봉이 안 되면 야후 분봉(공백 앞은 버림)
  const getBars = async (sym, sec, rth) => {
    const k = `${sym}:${sec}:${rth ? 'R' : 'A'}`;
    if (candleCache[k]) return candleCache[k];
    if (rth) return (candleCache[k] = (await broker.candles(sym, sec)).filter(b => clock(barTime(b.id)).session === 'regular'));
    const tb = tickBars(T[sym] || [], sec, now.getTime());
    if (tb.length >= MIN_BARS) return (candleCache[k] = tb);
    return (candleCache[k] = cutGaps(await broker.candles(sym, sec), sec));
  };
  const getDays = async sym => (dayCache[sym] ??= await broker.days(sym));
  const closing = clk.session === 'regular' && clk.et.min >= 15 * 60 + 45;
  const eodDate = () => (clk.session === 'after' || closing ? nextWeekday(clk.tradeDate) : clk.tradeDate);
  const lvText = st => [st.tpPx ? `익절 ${fmt(st.tpPx)}` : '', st.halfPx && !st.halfDone ? `절반 ${fmt(st.halfPx)}` : '', st.hslPx && !st.halfDone ? `절반손절 ${fmt(st.hslPx)}` : '', st.slPx ? `손절 ${fmt(st.slPx)}` : '', st.expDate ? `정리 ${st.expDate} 종가` : ''].filter(Boolean).join(' / ');

  // ✏️ 보유 중 줄 고치기 (12/11): 손절·익절만 바꿔 줄 글자가 달라지면, 종목·방향·수량이 같은 옛 줄의 보유 상태를 새 줄로 옮기고 라인만 다시 계산
  {
    const sig = r => r && `${r.sym}|${r.side}|${r.qty}`;
    for (const r of rules) {
      if (S.rules[r.key]) continue;
      const old = Object.entries(S.rules).find(([k, st]) => !keys.has(k) && !paused.has(k) && !st.ord && ['hold', 'selling'].includes(st.st) && sig(st.rule) === sig(r));
      if (!old) continue;
      const [ok, st] = old;
      delete S.rules[ok]; S.rules[r.key] = st; st.rule = r; st.exiting = null;
      const base = st.avg;
      if (base > 0) {
        if (r.sl) {
          if (r.sl.k === 'abs') st.slPx = tick(r.sl.v);
          else if (r.sl.k === 'pct') st.slPx = tick(base * (1 + r.sl.v / 100));
          // SL=LOW 는 기존 손절선 그대로
        } else st.slPx = null;
        if (r.tp) st.tpPx = tick(r.tp.k === 'abs' ? (r.tp.v < base * 0.5 ? base * (1 + r.tp.v / 100) : r.tp.v) : base * (1 + r.tp.v / 100)); else st.tpPx = null;
        if (r.half && !st.halfDone && st.slPx && st.slPx < base) st.halfPx = tick(base + r.half * (base - st.slPx)); else if (!r.half) st.halfPx = null;
        if (r.hsl && !st.halfDone && st.slPx && st.slPx < base) st.hslPx = tick(base - r.hsl * (base - st.slPx)); else if (!r.hsl) st.hslPx = null;
        if (r.eod && !st.expDate) st.expDate = eodDate(); else if (!r.eod && !r.exp) st.expDate = null;
      }
      if (r.side === 'SELL') st.lvSet = 1;
      say.push(`✏️ ${r.sym} 줄 고침 · 보유 ${((st.bought || 0) - (st.sold || 0)).toLocaleString()}주 그대로${lvText(st) ? ' · ' + lvText(st) : ''}`);
    }
  }

  // 절반 익절 뒤 본전 손절 유지 (12/15): 줄을 고쳐도(✎) 손절선이 본전 아래로 다시 내려가지 않게
  for (const r of rules) {
    const st = S.rules[r.key];
    if (st && st.st === 'hold' && st.halfDone && !st.hslDone && r.halfBE && st.avg > 0) { const be = tick(st.avg * 1.001); if (!st.slPx || st.slPx < be) st.slPx = be; }
  }
  // 0) 체결가 0으로 남은 기록 고치기 (12/15 MOC @0.00 오류): MOC면 그날 종가, 아니면 현재가
  for (const x of S.trades || []) {
    if (x.px > 0 || x.pxFixed) continue;
    try {
      const md = (String(x.why || '').match(/(\d{4}-\d{2}-\d{2}) MOC/) || [])[1];
      let p = null;
      if (md) { const b = (await getDays(x.sym)).find(b => b.date === md); p = b && b.c; }
      if (!(p > 0)) p = await getPx(x.sym);
      if (p > 0) { x.px = p; x.pnl = x.ref ? x.qty * (p - x.ref) : null; x.pxFixed = 1; say.push(`🛠 ${x.sym} ${x.qty}주 기록 체결가 0 → ${fmt(p)} 로 고침 · 손익 ${x.pnl != null ? Math.round(x.pnl) : '-'}`); }
    } catch (e) { log.push(`체결가 0 기록 고치기 실패 ${e.message}`); }
  }
  // 1) 걸려 있는 주문 확인 (규칙이 지워졌어도 주문은 끝까지 챙긴다)
  for (const [key, st] of Object.entries(S.rules)) {
    if (!st.ord) continue;
    const r = rules.find(x => x.key === key) || st.rule;
    const o = st.ord;
    let filled = 0, finished = false, avg = o.px;
    if (o.paper) {
      filled = o.qty; finished = true; avg = o.mkt || o.px || (await getPx(r.sym)); // 모의는 현재가로 체결
    } else {
      const row = (await getToday()).find(x => String(x.oder_no) === String(o.no) && String(x.oder_rctf_cncl_cls_code || '0') === '0');
      if (row) {
        o.date = row.oder_date;
        filled = Number(row.cntg_qty || 0);
        if (Number(row.cntg_crnc_prc) > 0) avg = Number(row.cntg_crnc_prc);
        const cancelled = Number(row.cncl_cnfr_qty || 0);
        const stat = String(row.ovrs_stck_oder_stat_cls_code || '0');
        if (['1', '2', '4'].includes(stat)) { finished = true; if (!filled) say.push(`❌ ${r.sym} ${o.side} 주문 거부: ${row.ovrs_stck_rfus_reas || stat}`); }
        else if (filled + cancelled >= o.qty || stat === '3') finished = true;
      } else if (now.getTime() - o.at > 15 * 60000) {
        // 당일 목록에서 사라짐(날짜 넘어감 등) → 잔고로 추정
        const h = (await getHold())[r.sym];
        const q = h ? h.qty : 0;
        filled = Math.max(0, Math.min(o.qty, o.side === 'BUY' ? q - o.base : o.base - q));
        finished = true;
        say.push(`ℹ️ ${r.sym} 주문 #${o.no} 내역 조회 안 됨 → 잔고로 ${filled}주 체결 처리. 확인 부탁`);
      }
      const age = now.getTime() - o.at;
      const mocWait = o.kind === 'MOC' && !(clk.session !== 'regular' || clk.et.min >= 16 * 60);
      if (!finished && !mocWait && age >= waitMs && !o.cancelSent && o.date) {
        try { await broker.cancel({ no: o.no, cls: o.cls, date: o.date }, o.qty - filled); o.cancelSent = now.getTime(); log.push(`${r.sym} #${o.no} 취소 요청`); }
        catch (e) { log.push(`취소 실패 ${e.message}`); }
      }
      if (!finished && o.cancelSent && now.getTime() - o.cancelSent > 5 * 60000) {
        finished = true; say.push(`⚠️ ${r.sym} #${o.no} 취소 확인 안 됨. 체결 ${filled}주로 처리. 앱에서 확인 부탁`);
      }
    }
    if (!finished) continue;
    // 체결가를 못 받은 경우(MOC px 0, 내역 사라짐 등) 0으로 기록되지 않게 현재가로 대신 (12/15 @0.00 오류)
    if (!(avg > 0)) { try { avg = await getPx(r.sym); say.push(`⚠️ ${r.sym} #${o.no} 체결가 못 받음 → 현재가 ${fmt(avg)}로 기록. 앱 체결가 확인 부탁`); } catch { /* 아래에서 0 방지 */ } }
    // 주문 마감 반영
    const prevFilled = o.counted || 0;
    const add = filled - prevFilled;
    if (o.side === 'BUY') {
      if (add > 0) {
        st.cost = (st.cost || 0) + add * avg;
        st.bought = (st.bought || 0) + add;
        if (r.sym === 'SOXL') extraDelta += add;
        // 체결가 기준으로 익절·손절 라인 계산
        const entry = st.cost / st.bought;
        const lv = levels(r, entry, st.pitLow);
        st.tpPx = lv.tp; st.slPx = lv.sl;
        st.avg = entry;
        if (r.half && st.slPx && st.slPx < entry && !st.halfDone) st.halfPx = tick(entry + r.half * (entry - st.slPx));
        if (r.hsl && st.slPx && st.slPx < entry && !st.halfDone) st.hslPx = tick(entry - r.hsl * (entry - st.slPx));
        if (r.eod && !st.expDate) st.expDate = eodDate();
        if (o.sigId) st.lastSig = o.sigId;
        try { (S.buys = S.buys || []).push({ t: now.getTime(), sym: r.sym, qty: add, px: avg }); if (S.buys.length > 80) S.buys.splice(0, S.buys.length - 80); } catch { }   // 12/24 차트에 매수 시점 표시
        say.push(`${tag}✅ ${r.sym} 매수 ${add}주 @${fmt(avg)}  (${o.why})${lvText(st) ? '\n   🎯 ' + lvText(st) : ''}`);
      }
      st.ord = null;
      if (st.bought >= (o.want ?? r.qty) || (st.bought > 0 && filled < o.qty)) {
        st.st = (r.tp || r.sl || r.exp || r.eod) ? 'hold' : 'done';
        if (st.bought < (o.want ?? r.qty)) say.push(`ℹ️ ${r.sym} ${st.bought}/${o.want ?? r.qty}주만 매수됨. 이 수량으로 진행`);
      } else {
        st.st = 'wait';
        st.tries = (st.tries || 0) + 1;
        if (st.tries >= 5) { st.st = 'error'; say.push(`⚠️ ${r.sym} 매수 5번 미체결 → 규칙 정지`); }
      }
    } else {
      if (add > 0) {
        st.sold = (st.sold || 0) + add;
        st.proceeds = (st.proceeds || 0) + add * avg;
        if (r.sym === 'SOXL') extraDelta -= add;
        if (o.half && !st.halfDone) {
          st.halfDone = 1; if (/^절반/.test(st.exiting || '')) st.exiting = null;
          if (o.hsl) { st.hslDone = 1; say.push(`↘ ${r.sym} 절반 손절 → 나머지 손절은 그대로 ${st.slPx ? fmt(st.slPx) : ''}`); }
          else if (r.halfBE) {
            const be = tick((st.avg || avg) * 1.001);
            if (!st.slPx || st.slPx < be) st.slPx = be;
            say.push(`↗ ${r.sym} 절반 매도 → 나머지 손절을 본전 ${fmt(be)} 로 올림`);
          } else say.push(`↗ ${r.sym} 절반 매도 → 나머지 손절은 그대로 ${st.slPx ? fmt(st.slPx) : ''}`);
        }
        say.push(`${tag}✅ ${r.sym} 매도 ${add}주 @${fmt(avg)}  (${o.why})`);
        // 앱(활동·오늘 날씨·웅덩이 카드)에 익절/손절 결과를 보여주려고 매도 체결을 기록 (최근 80건)
        try {
          const ref = st.avg || (st.cost && st.bought ? st.cost / st.bought : null);
          (S.trades = S.trades || []).push({ t: now.getTime(), d: clk.tradeDate, sym: r.sym, qty: add, px: avg, ref, pnl: ref ? add * (avg - ref) : null, why: String(o.why || '').slice(0, 60) });
          if (S.trades.length > 80) S.trades.splice(0, S.trades.length - 80);
          if (!paper) addDaily(clk.tradeDate, add, avg, ref);
        } catch { /* 기록 실패는 무시 */ }
      }
      st.ord = null;
      if (st.sold >= st.bought) {
        st.st = 'done';
        if (st.cost) {
          const pl = st.proceeds - st.cost;
          say.push(`🏁 ${r.sym} 끝  손익 ${pl >= 0 ? '+' : ''}$${fmt(pl)} (${fmt((pl / st.cost) * 100)}%)`);
        } else say.push(`🏁 ${r.sym} 매도 끝  ${st.sold}주 $${fmt(st.proceeds)}`);
      } else st.st = 'hold';
    }
  }

  // 2) 지워진 규칙 정리
  for (const k of Object.keys(S.rules)) if (!keys.has(k) && !paused.has(k) && !S.rules[k].ord) delete S.rules[k];

  // 3) 새 판단
  if (sessionOn) {
    // 3-0) RSI 웅덩이 규칙 종목의 현재가를 1분마다 기록 (주간거래 포함, 끊김 없는 분봉용)
    const nowMin = Math.floor(now.getTime() / 60000);
    for (const sym of new Set(rules.filter(r => !r.rth).map(r => r.sym))) {   // 12/23 손 주문 차트용: 줄이 있는 종목만 기록 (줄 없으면 호출 없음)
      if (quick) break;   // 줄 저장으로 깨운 실행은 시세 기록을 건너뛰고 바로 판단 (12/12, 바로 매수 지연 줄이기)
      try {
        const arr = (T[sym] ||= []);
        // ① 메리츠 실제 1분봉(완성된 봉)으로 시·고·저·종을 채운다 → 앱 차트와 같은 봉
        try {
          const one = await broker.candles(sym, 60);
          const map = new Map(arr.map(x => [x[0], x]));
          for (const b of one) {
            const m = Math.floor(barTime(b.id).getTime() / 60000) - 1;   // 메리츠 1분봉 id 는 끝난 시각 → 시작 분으로 (야후·차트와 같은 봉, 11/24 확인)
            if (!(m >= nowMin - TICK_KEEP_MIN && m < nowMin) || !(b.c > 0)) continue;
            const row = [m, b.o, b.h, b.l, b.c], old = map.get(m);
            if (!old || old.length < 5 || old[4] !== b.c || old[2] !== b.h || old[3] !== b.l) { map.set(m, row); ticksDirty = true; }
          }
          arr.length = 0; arr.push(...[...map.values()].sort((a, b) => a[0] - b[0]));
        } catch (e) { log.push(`${sym} 1분봉 실패(현재가로 대신) ${e.message}`); }
        // ② 1분봉이 없는 분(주간거래 등)은 매분 현재가로 메운다
        const p = await getPx(sym);
        if (p > 0 && (!arr.length || arr[arr.length - 1][0] < nowMin)) { arr.push([nowMin, p]); ticksDirty = true; }
        while (arr.length && arr[0][0] < nowMin - TICK_KEEP_MIN) { arr.shift(); ticksDirty = true; }
      } catch (e) { log.push(`${sym} 시세 기록 실패 ${e.message}`); }
    }
    // 하루 손실 한도: 오늘(거래일, 한국 10시~다음날 10시) 손실로 끝난 매매가 MANUAL_MAX_LOSS번(기본 2) 이상이면 새 매수 중지
    const maxLoss = num(vars.MANUAL_MAX_LOSS, 2);
    const lossesToday = (() => { const g = {}; for (const t of S.trades || []) { if (t.d !== clk.tradeDate || t.pnl == null) continue; const k = t.sym + '|' + t.ref; g[k] = (g[k] || 0) + t.pnl; } return Object.values(g).filter(v => v < 0).length; })();
    const haltBuy = maxLoss > 0 && lossesToday >= maxLoss;
    if (haltBuy && S.halt !== clk.tradeDate) { S.halt = clk.tradeDate; say.push(`🛑 오늘 웅덩이 손실 ${lossesToday}번 → 오늘(${clk.tradeDate} 거래일)은 새 매수 중지\n   들고 있는 건 그대로 손절·익절 관리, 내일 한국 10시에 다시 시작`); }
    if (!haltBuy && S.halt === clk.tradeDate) S.halt = null;   // 한도를 올리면 그날도 다시 매수
    for (const r of rules) {
      const st = S.rules[r.key] ??= r.side === 'SELL'
        ? { st: 'hold', bought: r.qty, sold: 0, rule: r }
        : { st: 'wait', bought: 0, sold: 0, rule: r };
      st.rule = r;
      // REPEAT: 다 팔려 끝나면 바로 다시 대기 (같은 신호로는 다시 안 삼 — lastSig 유지), 기한 지남은 다음 거래일에
      if (r.repeat && !st.ord && (st.st === 'done' || (st.st === 'expired' && (st.day || '') < clk.tradeDate))) {
        Object.assign(st, { st: 'wait', bought: 0, sold: 0, cost: 0, proceeds: 0, tpPx: null, slPx: null, expDate: null, exiting: null, tries: 0, pitLow: null, day: clk.tradeDate, halfDone: 0, halfPx: null, hslPx: null, hslDone: 0, avg: null, peak: null });   // 절반 매도 표시도 비워야 다음 매매에서 다시 절반 익절
      }
      if (['done', 'error', 'expired'].includes(st.st) || st.ord) continue;
      if (haltBuy && st.st === 'wait' && r.side !== 'SELL') continue;   // 손실 한도 넘은 날은 새로 안 삼
      let px;
      try { px = await getPx(r.sym); st.pxFails = 0; } catch (e) {
        log.push(`${r.sym} 시세 실패 ${e.message}`);
        st.pxFails = (st.pxFails || 0) + 1;
        if (st.pxFails === 3) say.push(`⚠️ ${r.sym} 시세 조회 3번 연속 실패: ${String(e.message).slice(0, 120)}`);
        continue;
      }
      // 이미 가진 주식(SELL) 의 퍼센트·R 라인은 평균단가 기준으로 한 번 계산
      if (r.side === 'SELL' && !st.lvSet) {
        const avg = paper ? px : ((await getHold())[r.sym] || {}).avg || px;
        const lv = levels(r, avg, null);
        st.tpPx = lv.tp; st.slPx = lv.sl; st.lvSet = 1;
        st.avg = avg;
        if (r.half && st.slPx && st.slPx < avg) st.halfPx = tick(avg + r.half * (avg - st.slPx));
        if (r.hsl && st.slPx && st.slPx < avg) st.hslPx = tick(avg - r.hsl * (avg - st.slPx));
        if (r.eod) st.expDate = eodDate();
        if (lvText(st)) say.push(`${tag}🎯 ${r.sym} ${r.qty}주 감시 시작 (기준 ${fmt(avg)}) ${lvText(st)}`);
      }
      const ctx = { px, clk, slip, stopSlip, stopTight, minStopW, blackout, blackTxt };
      if (st.st === 'wait') {
        try {
          if (r.pit && (!r.rth || clk.session === 'regular')) {
            const bars = await getBars(r.sym, r.pit.sec, r.rth);
            ctx.sig = pitSignal(bars, r.pit.depth);
            st.badRuns = 0;
            if (ctx.sig.short && S.warnBars !== clk.tradeDate) { S.warnBars = clk.tradeDate; say.push(`⚠️ ${r.sym} ${r.pit.sec / 60}분봉이 ${ctx.sig.n}개뿐이라 RSI 웅덩이 판단 보류 (100개 필요)`); }
          }
          if (r.trend) ctx.trend = trendOf(await getDays(r.sym), clk.tradeDate);
        } catch (e) {
          log.push(`${r.sym} 봉 조회 실패 ${e.message}`);
          st.badRuns = (st.badRuns || 0) + 1;
          if (st.badRuns === 3) say.push(`⚠️ ${r.sym} 봉 조회 3번 연속 실패 → 웅덩이를 놓칠 수 있음: ${String(e.message).slice(0, 120)}`);
          continue;
        }
      }
      // PEAK: 들고 있을 때 과매수 봉우리 확인
      if (st.st === 'hold' && r.peak && (!r.rth || clk.session === 'regular')) {
        try { ctx.peakSig = peakSignal(await getBars(r.sym, r.peak.sec, r.rth), r.peak.height); }
        catch (e) { log.push(`${r.sym} 봉 조회 실패 ${e.message}`); }
      }
      const d = decide(r, st, ctx);
      if (d.skipSig) { st.lastSig = d.skipSig; say.push(`⏭ ${r.sym} 웅덩이 건너뜀: ${d.why}`); }
      if (d.peakId) st.lastPeak = d.peakId;
      if (d.act === 'NONE' || d.act === 'WAIT_ORDER') continue;
      if (d.act === 'EXPIRE') { st.st = 'expired'; say.push(`⌛ ${r.sym} 매수 대기 만료: ${r.key}`); continue; }
      if (d.act === 'DONE') { st.st = 'done'; continue; }
      if (d.kind === 'MOC' && clk.session !== 'regular') continue;

      let qty = d.qty;
      const h = paper ? null : (await getHold())[r.sym];
      if (d.act === 'BUY') {
        // 12/30 손 주문 전체 보유(모든 줄 합계 + 체결 대기 매수)가 MANUAL_MAX_QTY(기본 1,000주)를 넘지 않게
        const cap = num(vars.MANUAL_MAX_QTY, 1000);
        const open = Object.entries(S.rules).reduce((t, [k, x]) => t + Math.max(0, (x.bought || 0) - (x.sold || 0)) + (k !== r.key && x.ord && x.ord.side === 'BUY' ? (+x.ord.qty || 0) : 0), 0);
        const room = cap - open;
        if (room <= 0) { if (!st.capWarned) say.push(`⚠️ ${r.sym} 매수 보류: 손 주문 보유 ${open}주 = 최대 ${cap}주`); st.capWarned = 1; continue; }
        st.capWarned = 0;
        if (qty > room) { say.push(`ℹ️ ${r.sym} 최대 ${cap}주 → ${qty}주 대신 ${room}주`); qty = room; }
      }
      if (d.act === 'BUY' && !paper) {
        const cash = await broker.cash();
        const can = Math.floor((cash - floor) / d.px);
        if (can < qty) {
          if (can <= 0) { if (!st.cashWarned) say.push(`⚠️ ${r.sym} 매수 보류: 현금 $${fmt(cash)} (하한 $${fmt(floor)})`); st.cashWarned = 1; continue; }
          say.push(`ℹ️ ${r.sym} 현금 부족 → ${qty}주 대신 ${can}주`);
          qty = can;
        }
      }
      if (d.act === 'SELL' && !paper) {
        const sellable = h ? h.sellable : 0;
        if (sellable < qty) {
          if (sellable <= 0) { if (!st.sellWarned) say.push(`⚠️ ${r.sym} 매도 보류: 매도가능 0주`); st.sellWarned = 1; continue; }
          qty = sellable;
        }
        if (/익절|손절|만기/.test(d.why) && !d.half && !st.exiting) st.exiting = d.why.replace(/ .*/, '');   // 절반 주문은 이어서 전량 매도 금지 (12/15)
      }
      if (d.act === 'SELL' && paper && /익절|손절|만기/.test(d.why) && !d.half && !st.exiting) st.exiting = d.why.replace(/ .*/, '');

      const side = d.act;
      const ord = { side, qty, kind: d.kind, px: d.px, why: d.why, at: now.getTime(), base: h ? h.qty : 0, counted: 0, want: (st.bought || 0) + qty, sigId: d.sigId || null, half: !!d.half, hsl: !!d.hsl };
      if (side === 'BUY') { if (d.pitLow) st.pitLow = d.pitLow; st.day = clk.tradeDate; }
      if (paper) {
        ord.paper = 1; ord.no = 'P' + now.getTime(); ord.mkt = px;
        if (!ord.px) ord.px = px;
        say.push(`${tag}📤 ${r.sym} ${side === 'BUY' ? '매수' : '매도'} ${qty}주 ${d.kind === 'MOC' ? 'MOC' : '지정가 ' + fmt(d.px)}  현재 ${fmt(px)} · ${d.why} · ${clk.session}`);
      } else {
        try {
          const res = await broker.order(side, r.sym, qty, d.kind, d.px);
          ord.no = res.no; ord.cls = res.cls; ord.date = null;
          say.push(`📤 ${r.sym} ${side === 'BUY' ? '매수' : '매도'} ${qty}주 ${d.kind === 'MOC' ? 'MOC' : '지정가 ' + fmt(d.px)}  현재 ${fmt(px)} · ${d.why} · ${clk.session} · #${res.no}`);
        } catch (e) {
          st.fails = (st.fails || 0) + 1; st.err = String(e.message || e).slice(0, 160);   // 12/24 실패 이유를 카드에 표시
          say.push(`❌ ${r.sym} 주문 실패 ${e.message}${st.fails >= 3 ? ' → 규칙 정지' : ''}`);
          if (st.fails >= 3) st.st = 'error';
          continue;
        }
      }
      st.ord = ord;
      st.st = side === 'BUY' ? 'buying' : 'selling';
      // 실주문은 바로 저장 (중간에 죽어도 같은 주문을 또 내지 않게)
      if (!paper) await saveVar('MANUAL_STATE', JSON.stringify(S));
    }
  }

  // 3-9) 손절 빠른 확인: 손절가가 걸린 보유 규칙이 있으면 이번 실행 동안 몇 초마다 현재가를 보고, 손절가 아래면 바로 판다
  if (!paper && sessionOn && fastSec > 0) {
    const slOf = (r, st) => st.slPx ?? (r.sl && r.sl.k === 'abs' ? r.sl.v : null);
    const tpOf = (r, st) => st.tpPx ?? (r.tp && r.tp.k === 'abs' ? r.tp.v : null);
    const watch = () => rules.filter(r => { const st = S.rules[r.key]; return st && st.st === 'hold' && !st.ord && (slOf(r, st) || tpOf(r, st) || (r.half && st.halfPx && !st.halfDone)) && !(r.rth && clk.session !== 'regular'); });   // 12/29 익절·절반 익절도 2초마다
    // 방금 낸 주문도 몇 초마다 체결 조회 → 다 체결되면 바로 다시 돌려 반영 (다음 분까지 안 기다림, 12/14)
    const pend = () => Object.values(S.rules).filter(st => st.ord && !st.ord.paper && st.ord.no && st.ord.kind !== 'MOC');
    const until = now.getTime() + 42000;
    let chkAt = Date.now();
    while ((watch().length || pend().length) && Date.now() + fastSec * 1000 < until) {
      await new Promise(res => setTimeout(res, fastSec * 1000));
      if (pend().length) {
        try {
          const rows = await broker.ordersToday();
          const hit = pend().some(st => { const row = rows.find(x => String(x.oder_no) === String(st.ord.no) && String(x.oder_rctf_cncl_cls_code || '0') === '0'); return row && Number(row.cntg_qty || 0) >= st.ord.qty; });
          if (hit) { S.rerun = 1; break; }
        } catch { /* 다음에 */ }
      }
      // 손절 감시 중에 새 줄이 저장되면(바로 매수 등) 감시를 끝내고 바로 다시 돌게 한다 (12/12)
      if (Date.now() - chkAt > 3000) {
        chkAt = Date.now();
        try { const v2 = await V.readAll(); if ((v2.MANUAL || '') !== (vars.MANUAL || '')) { S.rerun = 1; break; } } catch { /* 다음에 */ }
      }
      for (const r of watch()) {
        const st = S.rules[r.key], sl = slOf(r, st);
        let p; try { p = await broker.price(r.sym, clk.session); } catch { continue; }
        if (!(p > 0)) continue;
        // 12/29 익절·절반 익절도 빠른 확인 (전엔 1분에 한 번)
        const tp = tpOf(r, st), tpHit = !!(tp && p >= tp), hfHit = !tpHit && !!(r.half && st.halfPx && !st.halfDone && p >= st.halfPx);
        if (tpHit || hfHit) {
          const h = (await getHold())[r.sym];
          const left = Math.min((st.bought || 0) - (st.sold || 0), h ? h.sellable : 0);
          const qty = tpHit ? left : (left >= 2 ? Math.floor(left / 2) : left);
          if (qty <= 0) continue;
          const lim = tick(p * (1 - slip));
          const why = tpHit ? `익절 ${p} ≥ ${tp} (${fastSec}초 확인)` : `절반 매도 +${r.half}R ${p} ≥ ${st.halfPx} (${fastSec}초 확인)`;
          try {
            const res = await broker.order('SELL', r.sym, qty, 'LIMIT', lim);
            st.ord = { side: 'SELL', qty, kind: 'LIMIT', px: lim, why, at: Date.now(), base: h ? h.qty : 0, counted: 0, want: (st.bought || 0) + qty, sigId: null, no: res.no, cls: res.cls, date: null, half: !tpHit, hsl: false };
            if (tpHit) st.exiting = '익절';
            st.st = 'selling';
            say.push(`📤 ${r.sym} ${tpHit ? '익절' : '절반 익절'} ${qty}주 지정가 ${fmt(lim)}  현재 ${fmt(p)} · ${why} · ${clk.session} · #${res.no}`);
            await saveVar('MANUAL_STATE', JSON.stringify(S));
          } catch (e) { say.push(`❌ ${r.sym} 익절 주문 실패 ${e.message}`); }
          continue;
        }
        if (!sl) continue;
        const hs = p > sl && r.hsl && st.hslPx && !st.halfDone && p <= st.hslPx;   // 절반 손절 −xR (12/15)
        if (p > sl && !hs) continue;
        const h = (await getHold())[r.sym];
        const left = Math.min((st.bought || 0) - (st.sold || 0), h ? h.sellable : 0);
        const qty = hs ? (left >= 2 ? Math.floor(left / 2) : left) : left;
        if (qty <= 0) continue;
        const lim = tick(Math.min(p, hs ? st.hslPx : sl) * (1 - stopTight));
        try {
          const res = await broker.order('SELL', r.sym, qty, 'LIMIT', lim);
          if (hs) {
            st.ord = { side: 'SELL', qty, kind: 'LIMIT', px: lim, why: `절반 손절 −${r.hsl}R ${p} ≤ ${st.hslPx} (${fastSec}초 확인)`, at: Date.now(), base: h ? h.qty : 0, counted: 0, want: (st.bought || 0) + qty, sigId: null, no: res.no, cls: res.cls, date: null, half: true, hsl: true };
            st.st = 'selling';
            say.push(`📤 ${r.sym} 절반 손절 ${qty}주 지정가 ${fmt(lim)}  현재 ${fmt(p)} ≤ ${fmt(st.hslPx)} · #${res.no}`);
            await saveVar('MANUAL_STATE', JSON.stringify(S));
            continue;
          }
          st.ord = { side: 'SELL', qty, kind: 'LIMIT', px: lim, why: `${st.halfDone && st.avg && sl >= st.avg ? '본전익절' : '손절'} ${p} ≤ ${sl} (${fastSec}초 확인)`, at: Date.now(), base: h ? h.qty : 0, counted: 0, want: (st.bought || 0) + qty, sigId: null, no: res.no, cls: res.cls, date: null };
          st.exiting = st.halfDone && st.avg && sl >= st.avg ? '본전익절' : '손절'; st.st = 'selling';
          say.push(`📤 ${r.sym} 매도 ${qty}주 지정가 ${fmt(lim)}  현재 ${fmt(p)} · ${st.exiting} ${p} ≤ ${sl} (${fastSec}초 확인) · ${clk.session} · #${res.no}`);
          await saveVar('MANUAL_STATE', JSON.stringify(S));
        } catch (e) { say.push(`❌ ${r.sym} 손절 주문 실패 ${e.message}`); }
      }
    }
  }

  // 4) EXTRA_SHARES 맞추기 (SOXL 실거래만)
  if (extraDelta && !paper) {
    const cur = Number(vars.EXTRA_SHARES || 0);
    try { await saveVar('EXTRA_SHARES', String(cur + extraDelta), 'EXTRA_SHARES' in vars); say.push(`ℹ️ EXTRA_SHARES ${cur} → ${cur + extraDelta}`); }
    catch (e) { say.push(`⚠️ EXTRA_SHARES 갱신 실패 (${cur}→${cur + extraDelta}) 직접 고쳐주세요: ${e.message}`); }
  }

  if (ticksDirty) { try { await saveVar('MANUAL_TICKS', JSON.stringify(packTicks(T))); } catch (e) { log.push(`시세 기록 저장 실패 ${e.message}`); } }
  if (rules.some(r => !r.rth) && Math.floor(now.getTime() / 60000) % 5 === 0) { try { await archiveDay(T, vars, saveVar); } catch (e) { log.push(`주간거래 봉 보관 실패 ${e.message}`); } }
  S.lock = 0;
  S.last = `${clk.kst.date} ${clk.kst.hhmm} KST ${clk.session}`;
  const rerun = S.rerun; delete S.rerun;
  await saveVar('MANUAL_STATE', JSON.stringify(S));
  if (say.length) await notify(say.join('\n'));
  if (rerun && (process.env.CRON_SECRET || '').trim().length >= 16) {   // 새 줄 → 잠금 풀린 뒤 바로 한 번 더
    const ac = new AbortController(); const t = setTimeout(() => ac.abort(), 2500);
    try { await fetch(`https://${process.env.VERCEL_PROJECT_PRODUCTION_URL || 'hunter-v10.vercel.app'}/api/cron-manual?now=1`, { headers: { authorization: `Bearer ${(process.env.CRON_SECRET || '').trim()}` }, signal: ac.signal }); } catch { /* 끊은 것 */ }
    clearTimeout(t);
  }
  return { log, say, S };
}

// 메리츠 실제 연결. 토큰은 함수 메모리 → 없으면 MANUAL_TOKEN(CRON_SECRET 으로 암호화된 값) → 없으면 새로 발급
const KEY = () => crypto.createHash('sha256').update('manual-token:' + (process.env.CRON_SECRET || '')).digest();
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
let MEM_TOKEN = null;
function liveBroker(vars, saveVar) {
  const ensure = async (force) => {
    if (!force && MEM_TOKEN && MEM_TOKEN.exp > Date.now()) return MEM_TOKEN;
    if (!force && vars.MANUAL_TOKEN) { const c = open_(vars.MANUAL_TOKEN); if (c && c.exp > Date.now()) return (MEM_TOKEN = c); }
    MEM_TOKEN = await M.issueToken();
    try { await saveVar('MANUAL_TOKEN', seal(MEM_TOKEN)); } catch { /* 캐시 실패는 무시 */ }
    return MEM_TOKEN;
  };
  const w = fn => async (...a) => {
    try { return await fn(await ensure(false), ...a); }
    catch (e) { if (e.code === 'TOKEN_DEAD') return fn(await ensure(true), ...a); throw e; }
  };
  return {
    price: w((t, s, ses) => M.price(t, s, ses)),
    ordersToday: w(t => M.ordersToday(t)),
    holdings: w(t => M.holdings(t)),
    cash: w(t => M.cashUSD(t)),
    order: w((t, side, s, q, k, p) => M.order(t, side, s, q, k, p)),
    cancel: w((t, o, q) => M.cancel(t, o, q)),
    candles: w((t, s, sec) => M.candles(t, s, sec)),
    days: w((t, s) => M.days(t, s)),
  };
}

export default async function handler(req, res) {
  const secret = (process.env.CRON_SECRET || '').trim();
  if (!(secret.length >= 16 && safeEq(String(req.headers['authorization'] || ''), `Bearer ${secret}`)))
    return res.status(401).json({ ok: false, error: 'unauthorized' });
  let vars;
  try { vars = await V.readAll(); } catch (e) { return res.status(500).json({ ok: false, error: e.message }); }
  const saveVar = (n, v, exists = n in vars) => V.write(n, v, exists).then(() => { vars[n] = String(v); });
  try {
    const out = await runOnce({ vars, broker: liveBroker(vars, saveVar), saveVar, quick: String((req.query || {}).now || '') === '1' });
    return res.status(200).json({ ok: true, log: out.log, sent: out.say || [] });
  } catch (e) {
    // 잠금 풀기
    try { const S = JSON.parse(vars.MANUAL_STATE || '{}'); S.lock = 0; await saveVar('MANUAL_STATE', JSON.stringify(S)); } catch { /* 무시 */ }
    const msg = String(e && e.message || e).slice(0, 300);
    await tg(`⚠️ 조건주문 봇 오류: ${msg}`);
    return res.status(500).json({ ok: false, error: msg });
  }
}
