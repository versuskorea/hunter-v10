// pittools.js — 웅덩이 조건주문 줄 (목록 · 켜기/끄기 · 지우기 · 새 줄 · 매도 줄). 메인 대시보드와 같은 문법·같은 저장(/api/settings MANUAL)
// 사용: PT.mount(boxEl, manual)   manual = /api/dash 의 manual ({ lines, raw: { rules } })
(function () {
  const css = `
.pt .pl{display:flex;align-items:center;gap:8px;padding:7px 14px;border-bottom:1px dashed #1e2436}
.pt .pl .t{flex:1;font-size:12px;word-break:break-all;font-family:'JetBrains Mono',monospace}.pt .pl.off .t{color:#5a6278;text-decoration:line-through}
.pt .sw{flex:none;width:40px;height:24px;border-radius:99px;border:0;background:#2a3147;position:relative;padding:0}
.pt .sw::after{content:'';position:absolute;top:3px;left:3px;width:18px;height:18px;border-radius:50%;background:#8a93a8;transition:left .15s}
.pt .sw.on{background:#3ddc97}.pt .sw.on::after{left:19px;background:#fff}
.pt .eb{flex:none;border:0;background:#1b2440;color:#9fb7ff;border-radius:8px;width:30px;height:28px;font-size:13px}
.pt .ecx{width:100%;margin-top:6px;padding:8px;border-radius:12px;border:1px solid #222233;background:transparent;color:#8a93a8;font-size:13px}
.pt .xb{flex:none;border:0;background:#2a1820;color:#ff8a9a;border-radius:8px;width:30px;height:28px;font-size:13px}
.pt .pst{font-size:12px;white-space:nowrap;color:#8a93a8}.pt .pst.up{color:#22c55e}
.pt .ds{font-size:11px;color:#8a93a8;margin-top:2px;font-family:-apple-system,sans-serif}
.pt .nb{margin:0;padding:12px 14px;border-top:1px solid #222233}
.pt .nb .h{font-size:11.5px;color:#8a93a8}
.pt .g{display:grid;grid-template-columns:1fr 1fr 1fr;gap:6px;margin-top:6px}
.pt label{display:block;font-size:10.5px;color:#8a93a8;margin-bottom:2px}
.pt input,.pt select{width:100%;box-sizing:border-box;padding:7px;border-radius:9px;border:1px solid #222233;background:#0f1320;color:#f0f0f0;font-size:14px}
.pt .ob{display:flex;gap:6px;margin-top:8px;flex-wrap:wrap}
.pt .ob button{border:1px solid #222233;background:#0f1320;color:#8a93a8;border-radius:99px;padding:5px 10px;font-size:12px}
.pt .ob button.on{border-color:#3b82f6;color:#fff;background:#231c40}
.pt .pv{font-family:'JetBrains Mono',monospace;font-size:11px;color:#fbbf24;margin-top:8px;word-break:break-all}
.pt .btn{width:100%;margin-top:10px;padding:10px 16px;border-radius:12px;border:0;background:#3b82f6;color:#fff;font-size:15px;font-weight:700}
.pt .msg{padding:0 14px 12px;font-size:12px}.pt .msg.ok{color:#22c55e}.pt .msg.err{color:#fbbf24}
.pt .none{padding:14px;color:#666;font-size:12px}`;
  const st = document.createElement('style'); st.textContent = css; document.head.appendChild(st);

  const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const f2 = x => x == null || isNaN(x) ? '–' : Number(x).toFixed(2);
  const getPin = () => { try { return localStorage.getItem('dashPin') || sessionStorage.getItem('dashPin') || ''; } catch { return ''; } };
  let LINES = [], R = {}, BUSY = false, root = null, EDIT = null, EKIND = '', PXS = {}, HOLDS = {};   // EDIT = 고치는 중인 줄 (원문)
  const OPT = { RTH: false, EOD: true, REPEAT: false, SKIP: true, BE: true, PK: true, HS: true }, SOPT = { EOD: true, PK: false };   // 장 마감 정리 기본 켬 (12/14)
  const q = s => root.querySelector(s);

  function list() {
    const el = q('.lines');
    el.innerHTML = LINES.length ? LINES.map((l, i) => {
      const off = l.startsWith('#'), t = off ? l.replace(/^#\s*/, '').trim() : l, s = R[t] || R[l] || {};
      const held = (s.bought || 0) - (s.sold || 0);
      const lab = off ? `⏸ 멈춤${s.st === 'hold' ? ' · ' + held.toLocaleString() + '주' : ''}` : s.st === 'hold' ? `보유 ${held.toLocaleString()}주` : s.st === 'done' ? '끝' : (s.st || '대기');
      const det = s.st === 'hold' ? `<div class="ds">평단 ${f2(s.avg)} · ${s.halfDone && s.slPx >= s.avg ? '본전 익절선' : '손절'} ${f2(s.slPx)}${s.halfPx && !s.halfDone ? ' · 절반 ' + f2(s.halfPx) : ''}${s.hslPx && !s.halfDone ? ' · 절반손절 ' + f2(s.hslPx) : ''}${s.tpPx ? ' · 익절 ' + f2(s.tpPx) : ''}</div>${pnl(s, t)}` : s.st === 'done' ? pnl(s, t) : '';
      return `<div class="pl ${off ? 'off' : ''}"><button class="sw ${off ? '' : 'on'}" data-tog="${i}" aria-label="켜기/끄기"></button><div class="t">${esc(t)}${det}</div><span class="pst ${s.st === 'hold' ? 'up' : ''}">${esc(lab)}</span><button class="eb" data-ed="${i}" aria-label="고치기">✎</button><button class="xb" data-del="${i}" aria-label="지우기">✕</button></div>`;
    }).join('') : '<div class="none">등록된 줄 없음</div>';
    el.querySelectorAll('[data-tog]').forEach(b => b.onclick = () => { const i = +b.dataset.tog, l = LINES[i]; LINES[i] = l.startsWith('#') ? l.replace(/^#\s*/, '') : '# ' + l; save(LINES[i].startsWith('#') ? '멈춤 (기록 유지)' : '다시 켬'); });
    el.querySelectorAll('[data-ed]').forEach(b => b.onclick = () => edit(+b.dataset.ed));
    el.querySelectorAll('[data-del]').forEach(b => b.onclick = () => { const i = +b.dataset.del; if (!confirm('이 줄을 지울까요?\n' + LINES[i])) return; LINES.splice(i, 1); save('지움'); });
    const c = document.getElementById('ptCount'); if (c) c.textContent = LINES.length + '줄';
  }
  function pnl(s, line) {   // 줄별 손익 (12/15)
    const sym = (String(line).match(/^(\S+)/) || [])[1], cost = +s.cost || 0, bought = +s.bought || 0, sold = +s.sold || 0;
    if (!cost || !bought) return '';
    const avg = cost / bought, px = +((PXS[sym] || {}).last) || 0, held = bought - sold;
    if (held > 0 && !px) return '';
    const real = (+s.proceeds || 0) - sold * avg, tot = real + (held > 0 ? held * (px - avg) : 0), pct = tot / cost * 100, sg = v => (v >= 0 ? '+' : '−');
    return `<div class="ds">${held > 0 ? `현재 ${f2(px)} · ` : ''}<b style="color:${tot >= 0 ? '#ff5b6e' : '#4d8dff'}">${sg(tot)}$${Math.round(Math.abs(tot)).toLocaleString()} (${sg(pct)}${Math.abs(pct).toFixed(2)}%)</b>${held > 0 && sold ? ` · 실현 ${sg(real)}$${Math.round(Math.abs(real)).toLocaleString()}` : ''}</div>`;
  }
  function setEdit(l, kind) {
    EDIT = l; EKIND = kind || '';
    q('#nAdd').textContent = l && kind === 'b' ? '✓ 이 줄 고치기 (바로 저장)' : '＋ 이 줄 추가 (바로 저장)';
    q('#sAdd').textContent = l && kind === 's' ? '✓ 매도 줄 고치기 (바로 저장)' : '＋ 매도 줄 추가 (바로 저장)';
    q('#nCx').style.display = l && kind === 'b' ? '' : 'none'; q('#sCx').style.display = l && kind === 's' ? '' : 'none';
  }
  // ✎ 고치기: 줄을 만들기 칸에 불러온다 → 고친 뒤 버튼을 누르면 그 줄을 바꿔 저장 (켜짐/꺼짐은 그대로)
  function edit(i) {
    const l = LINES[i], t = l.replace(/^#\s*/, ''), s = R[l] || {};
    if (s.st === 'hold' || s.st === 'selling') {
      const n = lvLine(t); if (!n) return;
      if (LINES.some((x, k) => k !== i && x.replace(/^#\s*/, '') === n)) { msg('같은 줄이 이미 있어요', 1); return; }
      LINES[i] = (l.startsWith('#') ? '# ' : '') + n; save('손절·익절 고침 (보유 그대로)'); return;
    }
    let m = t.match(/^(\S+)\s+BUY\s+(\d+)\s+PIT(\d+M)\s*<\s*(\d+)\s+PEAK\d+M\s*>\s*(\d+)/i);
    const m2 = m ? null : t.match(/^(\S+)\s+BUY\s+(\d+)\s+(NOW|IF<=([\d.]+))(?:\s+PEAK(\d+M)\s*>\s*(\d+))?/i);
    if (m2) {   // 바로 / 가격 이하 매수 + 봉우리 익절
      q('#nSym').value = m2[1].toUpperCase(); q('#nQty').value = m2[2]; q('#nEnt').value = m2[4] ? 'IF' : 'NOW'; q('#nPx').value = m2[4] || ''; OPT.PK = !!m2[5]; if (m2[5]) { q('#nTf').value = m2[5].toUpperCase(); q('#nPeak').value = m2[6]; }
      const sl = t.match(/SL=(\S+)/i); q('#nSl').value = sl ? sl[1] : '';
      const tb = t.match(/TP=\+([\d.]+)%/i), sb = t.match(/SL=-([\d.]+)%/i);   // 위아래 같은 % 줄이면 그 값, 아니면 비움 (12/15)
      q('#nBoth').value = tb && sb && tb[1] === sb[1] ? tb[1] : ''; if (q('#nBoth').value) q('#nSl').value = '';
    }
    if (m) { q('#nEnt').value = 'PIT'; q('#nSl').value = ''; q('#nPx').value = ''; }
    if (m || m2) {
      if (m) { q('#nSym').value = m[1].toUpperCase(); q('#nTf').value = m[3].toUpperCase(); q('#nQty').value = m[2]; q('#nPit').value = m[4]; q('#nPeak').value = m[5]; }
      const h = t.match(/HALF=R([\d.]+)/i), r = t.match(/RISK=([\d.]+)/i);
      q('#nHalf').value = h ? h[1] : 0; q('#nRisk').value = r ? r[1] : 0;
      OPT.HS = /\bHSL=R/i.test(t);
      OPT.RTH = /\bRTH\b/i.test(t); OPT.EOD = /\bEOD\b/i.test(t); OPT.REPEAT = /\bREPEAT\b/i.test(t); OPT.SKIP = !/\bNARROW\b/i.test(t);
      opts(); setEdit(l, 'b'); q('#nAdd').scrollIntoView({ block: 'center', behavior: 'smooth' });
      msg('아래 칸에서 고친 뒤 “이 줄 고치기”를 누르세요'); return;
    }
    m = t.match(/^(\S+)\s+SELL\s+(\d+)/i);
    if (m) {
      const tp = t.match(/TP=(\S+)/i), sl = t.match(/SL=(\S+)/i);
      q('#sSym').value = m[1].toUpperCase(); q('#sQty').value = m[2]; q('#sTp').value = tp ? tp[1] : ''; q('#sSl').value = sl ? sl[1] : ''; SOPT.EOD = /\bEOD\b/i.test(t);
      const pk = t.match(/PEAK(\d+M)\s*>\s*(\d+)/i); SOPT.PK = !!pk; if (pk) { q('#nTf').value = pk[1].toUpperCase(); q('#nPeak').value = pk[2]; }
      sOpts(); setEdit(l, 's'); q('#sAdd').scrollIntoView({ block: 'center', behavior: 'smooth' });
      msg('아래 칸에서 고친 뒤 “매도 줄 고치기”를 누르세요'); return;
    }
    msg('이 줄은 만들기 칸 형식이 아니라 여기서 못 고쳐요 — 지우고 새로 추가하세요', 1);
  }
  // ✏️ 보유 중인 줄: 손절·익절만 바꾼다 (봇이 보유 상태를 새 줄로 옮김)
  function lvLine(t) {
    const cur = re => { const m = t.match(re); return m ? m[1] : ''; };
    const sl = prompt('손절 (가격 또는 -% · LOW) — 비우면 그대로 · ±0.1 처럼 쓰면 평단 위아래 같은 %로 익절·손절', cur(/\bSL=(\S+)/i)); if (sl === null) return null;
    const bm = sl.trim().match(/^(?:±|\+-|\+\/-)\s*([\d.]+)%?$/);   // ±0.1 → 위아래 같은 %
    if (bm && +bm[1] > 0) { let n = t.replace(/\s+(SL|TP)=\S+/gi, ''); return n + ` TP=+${+bm[1]}% SL=-${+bm[1]}%`; }
    const tp = prompt('익절 (가격, 또는 % — 1 이면 +1%) — 비우면 그대로, 0 이면 없앰', cur(/\bTP=(\S+)/i)); if (tp === null) return null;
    let n = t;
    if (sl.trim()) { const v = /^low$/i.test(sl.trim()) ? 'LOW' : xLv(sl, -1); if (!v) { alert('손절 값을 모르겠어요'); return null; } n = /\bSL=\S+/i.test(n) ? n.replace(/\bSL=\S+/i, 'SL=' + v) : n + ' SL=' + v; }
    if (tp.trim() === '0') n = n.replace(/\s+TP=\S+/i, '');
    else if (tp.trim()) { const v = xLv(tp, 1); if (!v) { alert('익절 값을 모르겠어요'); return null; } n = /\bTP=\S+/i.test(n) ? n.replace(/\bTP=\S+/i, 'TP=' + v) : n + ' TP=' + v; }
    return n === t ? null : n;
  }
  function commit(l, kind) {   // 고치는 중이면 그 줄을 바꾸고 true
    if (!EDIT || EKIND !== kind) return false;
    const i = LINES.indexOf(EDIT);
    if (i < 0) { setEdit(null); msg('고치던 줄이 목록에서 사라졌어요 — 다시 ✎ 눌러주세요', 1); return true; }
    const nl = (EDIT.startsWith('#') ? '# ' : '') + l;
    if (nl === EDIT) { msg('바뀐 게 없어요', 1); return true; }
    if (LINES.some((x, k) => k !== i && x.replace(/^#\s*/, '') === l)) { msg('같은 줄이 이미 있어요', 1); return true; }
    LINES[i] = nl; setEdit(null); save('고침'); return true;
  }
  function msg(t, err) { const m = q('.msg'); m.textContent = t; m.className = 'msg ' + (err ? 'err' : 'ok'); }
  async function save(m) {
    BUSY = true; list(); msg('저장 중…');
    try {
      const r = await fetch('/api/settings', { method: 'POST', headers: { 'x-pin': getPin(), 'content-type': 'application/json' }, body: JSON.stringify({ set: { MANUAL: LINES.join('\n') } }) });
      const j = await r.json(); if (!r.ok || !j.ok) throw new Error(j.error || r.status);
      msg(m + ' · 1분 안에 봇이 읽어요');
    } catch (e) { msg('저장 실패: ' + (e.message || e) + ' · 원래대로 다시 불러옴', 1); BUSY = false; refresh(); return; }
    BUSY = false;
  }
  function build() {
    const s = q('#nSym').value, tf = q('#nTf').value, n = Math.max(1, +q('#nQty').value || 1000), r = +q('#nRisk').value || 0, h = +q('#nHalf').value, pk = +q('#nPeak').value || 75, pt = Math.min(50, Math.max(5, +q('#nPit').value || 25));
    const ent = q('#nEnt').value, px = parseFloat(q('#nPx').value), sl = xLv(q('#nSl').value, -1), bth = Math.abs(parseFloat(q('#nBoth').value));
    let l;
    if (ent === 'PIT') l = `${s} BUY ${n} PIT${tf}<${pt} PEAK${tf}>${pk} SL=LOW`;
    else {   // 바로 / 가격 이하 매수 → 익절은 RSI 봉우리 (12/11)
      if (ent === 'IF' && !(px > 0)) return '';
      l = `${s} BUY ${n} ${ent === 'IF' ? 'IF<=' + px : 'NOW'}`;
      if (OPT.PK) l += ` PEAK${tf}>${pk}`;
      if (bth > 0) l += ` TP=+${bth}% SL=-${bth}%`; else if (sl) l += ' SL=' + sl;
      if (!(bth > 0) && !sl) return '';   // 손절 없는 매수 줄 금지 (12/15)
    }
    const hasSl = ent === 'PIT' || !!sl || bth > 0;
    if (h > 0 && hasSl) l += ` HALF=R${h}${OPT.BE ? 'BE' : ''}${OPT.HS ? ' HSL=R' + h : ''}`;   // HSL: −hR 에서 절반 손절 (12/15)
    if (OPT.EOD) l += ' EOD'; if (OPT.RTH) l += ' RTH';
    if (r > 0 && hasSl) l += ` RISK=${r}`; if (OPT.REPEAT && ent === 'PIT') l += ' REPEAT'; if (!OPT.SKIP && ent === 'PIT') l += ' NARROW';
    return l;
  }
  function opts() {
    q('#nOpts').innerHTML = [['RTH', '정규장만'], ['EOD', '장 마감 정리'], ['SKIP', '좁은 손절(1%↓) 건너뛰기'], ['BE', '절반 익절 뒤 본전 손절'], ['HS', '절반 손절 (−R)'], ['PK', '봉우리 익절 (바로·가격)']].map(([k, t]) => `<button class="${OPT[k] ? 'on' : ''}" data-k="${k}">${t}</button>`).join('');
    q('#nOpts').querySelectorAll('button').forEach(b => b.onclick = () => { OPT[b.dataset.k] = !OPT[b.dataset.k]; opts(); });
    q('#nPrev').textContent = build() || '진입 가격·손절(또는 위아래 %)을 넣어주세요';
  }
  function xLv(v, sign) {
    v = String(v || '').trim().replace(/\s/g, '').replace('−', '-'); if (!v) return '';
    if (v.endsWith('%')) { const n = Math.abs(parseFloat(v)); if (!(n > 0)) return ''; return (sign < 0 ? '-' : '+') + n + '%'; }
    const n = parseFloat(v); if (!(n > 0)) return ''; if (n <= 10) return (sign < 0 ? '-' : '+') + n + '%';   // 10 이하 숫자는 % 로 (TP 1 → +1%, 12/15)
  return String(n);
  }
  function sBuild() {
    const s = q('#sSym').value, n = Math.max(1, Math.trunc(+q('#sQty').value || 1));
    if (SOPT.NOW) return `${s} SELL ${n} NOW`;   // 즉시 매도 (12/15)
  let tp = xLv(q('#sTp').value, 1), sl = xLv(q('#sSl').value, -1);
  const both = Math.abs(parseFloat(q('#sBoth').value)), base = parseFloat(q('#sBase').value);
  if (both > 0) {   // 위아래 같은 % — 기준가를 넣으면 그 가격, 비우면 평단 기준
    if (base > 0) { tp = (base * (1 + both / 100)).toFixed(2); sl = (base * (1 - both / 100)).toFixed(2); }
    else { tp = '+' + both + '%'; sl = '-' + both + '%'; }
  }
    if (!tp && !sl && !SOPT.EOD && !SOPT.PK) return '';
    let l = `${s} SELL ${n}`;
    if (tp) l += ' TP=' + tp; if (SOPT.PK) l += ` PEAK${q('#nTf').value}>${+q('#nPeak').value || 75}`; if (sl) l += ' SL=' + sl; if (SOPT.EOD) l += ' EOD';
    return l;
  }
  function sOpts() {
    q('#sOpts').innerHTML = [['NOW', '⚡ 지금 바로 매도'], ['PK', 'RSI 봉우리 익절 (위 봉·봉우리 RSI)'], ['EOD', '장 마감 정리']].map(([k, t]) => `<button class="${SOPT[k] ? 'on' : ''}" data-k="${k}">${t}</button>`).join('');
    q('#sOpts').querySelectorAll('button').forEach(b => b.onclick = () => { SOPT[b.dataset.k] = !SOPT[b.dataset.k]; sOpts(); });
    q('#sPrev').textContent = (sBuild() || '익절이나 손절을 넣어주세요') + bInfo();
  }
function bInfo() {   // 위아래 % 미리보기: 기준과 실제 라인
  const both = Math.abs(parseFloat(q('#sBoth').value)); if (!(both > 0)) return '';
  const sym = q('#sSym').value, b = parseFloat(q('#sBase').value), h = ((HOLDS || {})[sym] || {}).avg, base = b > 0 ? b : h;
  if (!(base > 0)) return ' · 기준: 평단 (지금 보유 없음 — 기준가를 넣거나 [현재가])';
  return ` · 기준 ${b > 0 ? '입력' : '평단'} ${base.toFixed(2)} → 익절 ${(base * (1 + both / 100)).toFixed(2)} / 손절 ${(base * (1 - both / 100)).toFixed(2)}`;
}
  async function refresh() {
    if (BUSY) return;
    try {
      const r = await fetch('/api/dash', { headers: { 'x-pin': getPin() }, cache: 'no-store' }); const j = await r.json(); if (!r.ok) return;
      if (BUSY) return;
      PXS = j.px || {}; HOLDS = (j.acct1 || {}).hold || {};
      const mn = j.manual || {}; R = (mn.raw && mn.raw.rules) || {}; LINES = (mn.lines || []).slice(); list(); if (q('#sOpts')) sOpts();
    } catch { /* 다음에 */ }
  }
  function mount(box, manual) {
    root = box; root.classList.add('pt');
    const sel = (id, o) => `<select id="${id}">${o}</select>`, inp = (id, v, t, m) => `<input id="${id}" type="${t || 'number'}" inputmode="${m || 'numeric'}" value="${v}">`;
    root.innerHTML = `<div class="lines"></div>
<div class="nb"><div class="h">새 줄 추가 · 진입은 웅덩이·바로·가격 이하, 익절은 RSI 봉우리</div><div class="g">
<div><label>종목</label>${sel('nSym', '<option>SOXL</option><option>SOXS</option>')}</div>
<div><label>진입</label>${sel('nEnt', '<option value="PIT">웅덩이</option><option value="NOW">바로 매수</option><option value="IF">가격 이하</option>')}</div>
<div><label>진입가 (가격 이하)</label><input id="nPx" type="number" inputmode="decimal" step="0.01" placeholder="예: 29.5"></div>
<div><label>위아래 % (바로·가격: 체결가 기준 익절·손절)</label><input id="nBoth" type="number" inputmode="decimal" step="0.01" placeholder="예: 0.5" value="0.5"></div>
<div><label>손절 (웅덩이 아닐 때)</label><input id="nSl" type="text" placeholder="예: 28.8 또는 -3%"></div>
<div><label>봉</label>${sel('nTf', '<option value="1M">1분봉</option><option value="3M">3분봉</option><option value="5M">5분봉</option>')}</div>
<div><label>최대 수량</label>${inp('nQty', 1000)}</div>
<div><label>RISK ($)</label>${inp('nRisk', 500)}</div>
<div><label>절반 익절 (R)</label><input id="nHalf" type="number" inputmode="decimal" step="0.1" value="0.5"></div>
<div><label>웅덩이 RSI (이 아래)</label>${inp('nPit', 25)}</div>
<div><label>봉우리 RSI (이 위)</label>${inp('nPeak', 75)}</div>
</div><div class="ob" id="nOpts"></div><div class="pv" id="nPrev"></div><button class="btn" id="nAdd">＋ 이 줄 추가 (바로 저장)</button><button class="ecx" id="nCx" style="display:none">고치기 취소</button></div>
<div class="nb"><div class="h">갖고 있는 주식 매도 줄 (익절·손절) · 스나이퍼 물량 말고 따로 산 것만 · %는 평균단가 기준</div><div class="g">
<div><label>종목</label>${sel('sSym', '<option>SOXL</option><option>SOXS</option>')}</div>
<div><label>수량</label>${inp('sQty', 500)}</div>
<div><label>익절 (가격 또는 +%)</label><input id="sTp" type="text" placeholder="예: 36 또는 +5%"></div>
<div><label>손절 (가격 또는 −%)</label><input id="sSl" type="text" placeholder="예: 30 또는 -3%"></div>
<div><label>위아래 같은 % (넣으면 익절·손절 대신)</label><input id="sBoth" type="number" inputmode="decimal" step="0.01" placeholder="예: 0.1"></div>
<div><label>기준가 (비우면 평단)</label><div style="display:flex;gap:4px"><input id="sBase" type="number" inputmode="decimal" step="0.01" placeholder="평단"><button type="button" id="sNow" class="eb" style="width:auto;padding:0 8px">현재가</button></div></div>
</div><div class="ob" id="sOpts"></div><div class="pv" id="sPrev"></div><button class="btn" id="sAdd">＋ 매도 줄 추가 (바로 저장)</button><button class="ecx" id="sCx" style="display:none">고치기 취소</button></div>
<div class="msg"></div>`;
    ['#nSym', '#nEnt', '#nPx', '#nBoth', '#nSl', '#nTf', '#nQty', '#nRisk', '#nHalf', '#nPit', '#nPeak'].forEach(s => q(s).addEventListener('input', () => { q('#nPrev').textContent = build() || '진입 가격·손절(또는 위아래 %)을 넣어주세요'; q('#sPrev').textContent = sBuild() || '익절이나 손절을 넣어주세요'; }));
    ['#sSym', '#sQty', '#sTp', '#sSl', '#sBoth', '#sBase'].forEach(s => q(s).addEventListener('input', sOpts));
    q('#sNow').onclick = () => { q('#sBase').value = (PXS[q('#sSym').value] || {}).last || ''; sOpts(); };
    q('#nCx').onclick = q('#sCx').onclick = () => { setEdit(null); msg('고치기 취소'); };
    q('#nAdd').onclick = () => { const l = build(); if (!l) { msg('진입 가격·손절(또는 위아래 %)을 넣어주세요', 1); return; } if (commit(l, 'b')) return; if (LINES.includes(l)) { msg('같은 줄이 이미 있어요', 1); return; } LINES.push(l); save('추가함'); };
    q('#sAdd').onclick = () => { const l = sBuild(); if (!l) { msg('익절·손절·봉우리 중 하나를 넣어주세요', 1); return; } if (/ SELL \d+ NOW$/.test(l) && !confirm(`지금 바로 팝니다\n${l}`)) return; if (commit(l, 's')) return; if (LINES.includes(l)) { msg('같은 줄이 이미 있어요', 1); return; } LINES.push(l); save('매도 줄 추가함'); };
    opts(); sOpts(); refresh();
    const mn = manual || {}; R = (mn.raw && mn.raw.rules) || {}; LINES = (mn.lines || []).slice(); list();
    clearInterval(window.__ptT); window.__ptT = setInterval(() => { if (!document.hidden) refresh(); }, 20000);
  }
  window.PT = { mount, refresh };
})();
