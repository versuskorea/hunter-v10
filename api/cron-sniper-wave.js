// api/cron-sniper-wave.js — Vercel Cron → sniper-bot 'Sniper Wave' (짧은 실행)
// 2026-12-11: Actions 무료 한도 절약. 크론은 UTC 13~20시 :29·:49·:59 에 부르고,
// 여기서 미국 동부시각(서머타임 자동)이 체크 1분 전일 때만 실행시킨다.
//   ET 9:59, 10:29 … 15:29 → 그 체크 하나 처리 / ET 15:49 → 15:50 청산
import { dispatch } from './_sniper.js';

const SLOTS = new Set(['09:59', '15:49']);
for (let h = 10; h <= 15; h++) { SLOTS.add(`${String(h).padStart(2, '0')}:29`); if (h < 15) SLOTS.add(`${String(h).padStart(2, '0')}:59`); }

export default function handler(req, res) {
  const et = new Intl.DateTimeFormat('en-GB', { timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date());
  if (!SLOTS.has(et)) return res.status(200).json({ ok: true, skip: true, et });
  return dispatch(req, res, 'sniper-wave.yml', null);
}
