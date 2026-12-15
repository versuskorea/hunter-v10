// 공용 시각·가격 도구 (돌파·밤돌파·대시보드·1분봉에서 씀)
// 웅덩이(조건주문) 봇은 12/16 삭제 — 이 파일엔 시각(clock)과 가격 반올림(tick)만 남김

// ── 시각 ───────────────────────────────────────────────
function parts(d, tz) {
  const f = new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short', hour12: false });
  const o = {}; for (const p of f.formatToParts(d)) o[p.type] = p.value;
  const hour = Number(o.hour) % 24;
  return { date: `${o.year}-${o.month}-${o.day}`, wd: o.weekday, min: hour * 60 + Number(o.minute), hhmm: `${String(hour).padStart(2, '0')}:${o.minute}` };
}
const nextWeekday = (date) => {
  const d = new Date(date + 'T12:00:00Z');
  do d.setUTCDate(d.getUTCDate() + 1); while ([0, 6].includes(d.getUTCDay()));
  return d.toISOString().slice(0, 10);
};
export function clock(now = new Date()) {
  const et = parts(now, 'America/New_York');
  const kst = parts(now, 'Asia/Seoul');
  const wd = et.wd, m = et.min;
  const weekday = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'].includes(wd);
  let session = 'closed';
  if (weekday && m >= 4 * 60 && m < 9 * 60 + 30) session = 'pre';
  else if (weekday && m >= 9 * 60 + 30 && m < 16 * 60) session = 'regular';
  else if (weekday && m >= 16 * 60 && m < 19 * 60 + 50) session = 'after';   // 메리츠는 애프터장 주문을 19:50 ET(한국 09:50·서머타임 08:50)에 닫는다 → 그 10분은 closed
  else if ((['Sun', 'Mon', 'Tue', 'Wed', 'Thu'].includes(wd) && m >= 20 * 60) || (weekday && m < 4 * 60)) session = 'day'; // 주간거래
  // 거래일: 20:00 ET 이후 주간거래는 다음 거래일 소속
  let tradeDate = et.date;
  if (m >= 20 * 60 || !weekday) tradeDate = nextWeekday(et.date);
  return { et, kst, session, tradeDate };
}
export { nextWeekday };

export const tick = p => Math.round(p * 100) / 100;
