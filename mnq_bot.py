#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
MNQ 방어모드 자동매매   ·   v5.0  (2026-09-25)

버전 규칙: 정수=기능 변경 / 소수점=버그·표시 수정
  v5.7  고점 가드: 전일 종가가 DD_LB(126)일 최고 종가 대비 −DD_CUT(20%) 이하면
        총 계약을 DD_MULT(0.5)배로 (최소 TIERS) — 백테 eng36 ddX 와 동일. DD_CUT=0 이면 끔
  v5.6  잔고 수량 필드 fm_ustl_qty 수정 + 매수/매도 구분(순보유, 숏은 −)
        16:00 판정 시 웨이브 잔여 포지션이 계좌에 남아 있으면 봇이 먼저 청산
        계좌가 순숏이면 봇 주문 중단 + 경고
        상쇄분+실주문분 매수를 한 티어로 기록 (앱에 T1·T2로 쪼개 보이던 문제)
  v5.0  마감 전 사전수집 → 16:00:03 부터 최신 1페이지만 조회(3초 재시도), 04:57 cron
  v4.7  진단: 마감 전후(15:57~16:02 ET) 한투 봉 표시 — 봉 시각 표기(시작/끝) 확인용
  v4.6  분봉 페이지 한도 45(1분봉 3거래일 확보), 봉 시각 ET/KST 자동 판별, 주말 날짜 제거
  v4.5  종가 필드 last_price 대응 + 시간대 판별 로그
  v4.4  분봉 파싱: output1/2 어느 쪽이든 봉 탐색, 메타 행은 페이징 키로만
  v4.3  분봉 응답 진단 로그(필드·시각·페이징)
  v4.2  한투 현재가 파싱 보정(100배 스케일·EXCH_CD·필드 확장)
  v4.1  QUOTE_TEST=1 시세 진단 모드 추가
  v4.0  LIVE 복리 복구(equity·realized 갱신), 매도 후 포지션 즉시 정리,
        잔고 0일 때 기록 유지, 한투 분봉 조합 재시도·호출 간격,
        분봉 지연 시 실시간 현재가 대체, 응답 dict 정규화
  v3    T1 양방향(ATK_MODE=2), MA20 일봉 보강, step 재계산
  매수: min(전일종가, 그제종가) × (1 − BUY_PCT/100), 틱 내림
  매도: 각 티어 진입가 × (1 + SELL_PCT/100), 틱 올림
  청산: HOLD_DAYS 경과 시 MOC (시장가)
  규칙: MOC가 있는 날엔 다른 매도 주문을 넣지 않음

모드
  PAPER : 시세 조회 + 신호 계산 + 상태 저장 (주문 없음)  ← 기본
  LIVE  : 한투 API로 실제 주문 (해외선물은 모의투자 미지원 → 실계좌만)

실행
  python mnq_bot.py              # PAPER
  MODE=LIVE python mnq_bot.py    # LIVE
"""
import os, json, math, sys, time, re
from datetime import datetime, timedelta, timezone
import urllib.request, urllib.parse, urllib.error

# ─────────── 설정 ───────────
def _flag(name, default="0"):
    """환경변수를 유연하게 불리언으로 — 공백/대소문자/true 허용"""
    v = (os.getenv(name) or default).strip().lower()
    return v in ("1", "true", "yes", "y", "on")

BOT_VER    = "v6.1"
MODE       = os.getenv("MODE", "PAPER").strip().upper()
QTY        = int(os.getenv("QTY", "1"))        # 티어당 계약수
TIERS      = int(os.getenv("TIERS", "3"))      # 최대 티어
HOLD_DAYS  = int(os.getenv("HOLD_DAYS", "3"))  # 보유일(거래일)
ROLL_STOP_DAYS = int(os.getenv("ROLL_STOP_DAYS", "14"))  # 만기 N일 전에 다음 월물로 전환
BUY_PCT    = float(os.getenv("BUY_PCT", "0.3"))
SELL_PCT   = float(os.getenv("SELL_PCT", "0.5"))
TICK       = 0.25
MULT       = 2                                  # MNQ 승수 $2
NET_ORDERS = os.getenv("NET_ORDERS", "1") not in ("0", "false", "False")   # v5.2 같은 날 매도·매수 상쇄
MARGIN_USD = float(os.getenv("MARGIN_USD", "3138"))   # 개시증거금 (달러)
FX         = float(os.getenv("FX", "1350"))           # 환율
# ── 자본 / 복리 ──
TOTAL_PAID = float(os.getenv("TOTAL_PAID", "4500")) * 1e4   # 총 납입액 (만원) — 입금하면 갱신
INTRA_FEED = float(os.getenv("INTRA_FEED", "0.2"))           # 웨이브(장중) 누적 실현손익 중 봇 자산에 반영할 비율
INTRA_STATE_FILE = os.getenv("INTRA_STATE", "mnq_intra_state.json")
INITIAL_CAP = float(os.getenv("INITIAL_CAP", "4500")) * 1e4 # 최초 자본 (복리 기준선, 고정)
PER_CONTRACT = float(os.getenv("PER_CONTRACT", "1000")) * 1e4  # 수익 N만마다 총계약 +1
BUFFER     = float(os.getenv("BUFFER", "30")) / 100   # 여유 버퍼
# v5.5: 레버리지 기준 계약수. >0 이면 총 계약 = 자산 × SIZE_LEV ÷ (가격 × $2 × 환율)
#       (지수가 오를수록 1계약이 커져 레버리지가 저절로 올라가던 문제 해결) · 0 이면 예전 복리 방식
SIZE_LEV   = float(os.getenv("SIZE_LEV", "6.5"))
LAD_ORDER  = os.getenv("LAD_ORDER", "mid")            # mid / back / front
# ── 공격모드 (T1 자리에만 적용) ──
#   ATK_MODE  0=끄기(항상 방어)  1=T1만 공격  2=T1 양방향(공격 우선, 미충족이면 방어도)
#   ATK_MODE 를 지정하지 않으면 기존 ATK_ON 값을 따른다.
ATK_MODE   = int(float(os.getenv("ATK_MODE", "1" if _flag("ATK_ON", "1") else "0")))
ATK_ON     = ATK_MODE > 0
ATK_BOTH   = ATK_MODE == 2
ATK_MA     = int(os.getenv("ATK_MA", "20"))
ATK_BUY    = float(os.getenv("ATK_BUY", "0.5"))
ATK_SELL   = float(os.getenv("ATK_SELL", "0.5"))
# ── 포모 부스트: N일 연속 상승 뒤 공격 진입이면 계약 배수 ──
FOMO_DAYS  = int(os.getenv("FOMO_DAYS", "4"))      # 0=끔, 4=4일 연속 상승
FOMO_MULT  = float(os.getenv("FOMO_MULT", "2.0"))  # 배수
# ── v5.7 고점 가드: 고점 대비 깊게 빠진 구간에서는 계약을 줄인다 ──
DD_CUT     = float(os.getenv("DD_CUT", "0.20") or 0)   # 0=끔, 0.20=126일 고점 대비 −20% 이하
DD_MULT    = float(os.getenv("DD_MULT", "0.5"))         # 그때 총 계약 배수
MA_PAUSE   = int(float(os.getenv("MA_PAUSE", "0") or 0))   # v5.8 0=끔, 200=전일 종가가 200일선 아래면 봇 신규 매수 쉼 (웨이브는 그대로)
DD_LB      = int(float(os.getenv("DD_LB", "126")))      # 고점 기간(거래일)

STATE_FILE = os.getenv("STATE_FILE", "mnq_state.json")
TG_TOKEN   = os.getenv("TG_TOKEN", "")
TG_CHAT    = os.getenv("TG_CHAT", "")

# 한투 API (LIVE 전용)
KIS_KEY    = os.getenv("KIS_APP_KEY", "")
KIS_SECRET = os.getenv("KIS_APP_SECRET", "")
KIS_ACCT   = os.getenv("KIS_ACCOUNT_NO", "")   # 8자리
KIS_PROD   = os.getenv("KIS_ACCOUNT_CODE", "08")
KIS_BASE   = "https://openapi.koreainvestment.com:9443"
SYMBOL     = os.getenv("SYMBOL", "MNQ")        # 종목 루트

# ─────────── 유틸 ───────────
flr = lambda v: math.floor(v / TICK) * TICK
cel = lambda v: math.ceil (v / TICK) * TICK

def log(*a):
    ts = datetime.now(timezone(timedelta(hours=9))).strftime("%m-%d %H:%M")
    print(f"[{ts}]", *a, flush=True)

# v6.1 한투 API 문제(신청·결제 만료, 키 오류, 서버 무응답)를 모아 두었다가 첫 알림 앞에 따로 보낸다
_KIS_ISSUES = {"sub": [], "auth": [], "down": [], "sent": False}
_SUB_PAT = re.compile(r"EGW00550|신청|미신청|만료|구독|권한|이용.*불가|미등록|subscri", re.I)

def _kis_note(code, msg):
    t = f"{code} {msg}".strip()[:120]
    if code == "TIMEOUT": _KIS_ISSUES["down"].append(t)
    elif _SUB_PAT.search(t): _KIS_ISSUES["sub"].append(t)
    elif re.search(r"토큰|token|EGW0010|EGW0012|appkey|appsecret", t, re.I): _KIS_ISSUES["auth"].append(t)

def _kis_alert_text():
    a = []
    if _KIS_ISSUES["sub"]:
        a.append("🚨 <b>한투 API 신청·결제 문제 의심</b>\n" + _KIS_ISSUES["sub"][0]
                 + "\n→ 한투에서 해외선물 CME 시세 신청(월 이용료) 기간·결제 확인")
    if _KIS_ISSUES["auth"]:
        a.append("🚨 <b>한투 API 키·토큰 오류</b>\n" + _KIS_ISSUES["auth"][0])
    if _KIS_ISSUES["down"] and not a:
        a.append(f"⚠️ <b>한투 서버 응답 없음</b> (시간 초과 {len(_KIS_ISSUES['down'])}번) — 결제 문제는 아님, 한투 장애·점검 가능성")
    return "\n\n".join(a)

def notify(msg):
    if not _KIS_ISSUES["sent"]:
        _al = _kis_alert_text()
        if _al:
            _KIS_ISSUES["sent"] = True
            notify(_al)
    log(msg.replace("\n", " | "))
    if TG_TOKEN and TG_CHAT:
        try:
            url = f"https://api.telegram.org/bot{TG_TOKEN}/sendMessage"
            data = urllib.parse.urlencode({
                "chat_id": TG_CHAT, "text": msg, "parse_mode": "HTML"
            }).encode()
            try:
                urllib.request.urlopen(urllib.request.Request(url, data=data), timeout=10)
            except urllib.error.HTTPError as e:
                if e.code != 400: raise
                # v5.9 오류 문구의 <urlopen error …> 같은 꺾쇠가 HTML 로 읽혀 400 — 태그 빼고 일반 글로 다시
                plain = re.sub(r"<[^>]*>", "", msg)
                data = urllib.parse.urlencode({"chat_id": TG_CHAT, "text": plain}).encode()
                urllib.request.urlopen(urllib.request.Request(url, data=data), timeout=10)
        except Exception as e:
            log("텔레그램 실패:", e)

def load_state():
    if os.path.exists(STATE_FILE):
        with open(STATE_FILE, encoding="utf-8") as f:
            return json.load(f)
    return {"positions": [], "history": [], "realized": 0.0, "equity": TOTAL_PAID, "step": 0}

def save_state(s):
    with open(STATE_FILE, "w", encoding="utf-8") as f:
        json.dump(s, f, ensure_ascii=False, indent=2)

# ─────────── 시세 ───────────
HUNTER_API = (os.getenv("HUNTER_API") or "https://hunter-v10.vercel.app").rstrip("/")
CLOSE_1600 = _flag("CLOSE_1600", "1")   # 16:00 ET(한국 5시) 종가 사용
DATA_SYMBOL = os.getenv("DATA_SYMBOL", "^NDX")     # 폴백 데이터 (만기 없는 지수)
USE_CONTRACT_SYM = _flag("USE_CONTRACT_SYM", "1")   # 거래 월물과 같은 심볼 우선
USE_KIS_QUOTE = _flag("USE_KIS_QUOTE", "1")         # 한투 시세 우선 사용
# ── 운용 스위치 ──
PAUSE_BUY = _flag("PAUSE_BUY", "0")   # 신규 매수만 중단 (보유분은 정상 청산)
PAUSE_ALL = _flag("PAUSE_ALL", "0")   # 전체 중단 (알림만)
CLOSE_ALL = _flag("CLOSE_ALL", "0")   # 보유분 전량 청산
FORCE_RUN = _flag("FORCE_RUN", "0")   # 장 마감 전/중복이어도 강제 실행 (테스트용)
# ── 미국 휴장일·단축장 (CME 주식선물도 이날은 일찍 멈춤 → 16:00 시장가가 체결 안 됨) ──
#   휴장일: 판정 안 하고, 그날 봉은 종가 목록에서 뺀다 (전일·그제 종가 = 실제 거래일)
#   단축장: 판정 안 함 (그날 마지막 가격은 다음 거래일의 전일 종가로 그대로 씀)
#   Variables MNQ_HOLIDAYS / MNQ_EARLY 로 날짜 추가 가능 (쉼표 구분)
HOLIDAYS = {"2026-01-01", "2026-01-19", "2026-02-16", "2026-04-03", "2026-05-25", "2026-06-19", "2026-07-03",
            "2026-09-07", "2026-11-26", "2026-12-25", "2027-01-01", "2027-01-18", "2027-02-15", "2027-03-26",
            "2027-05-31", "2027-06-18", "2027-07-05", "2027-09-06", "2027-11-25", "2027-12-24"}
EARLY = {"2026-11-27", "2026-12-24", "2027-11-26"}
HOLIDAYS |= {x.strip() for x in (os.getenv("MNQ_HOLIDAYS") or "").split(",") if x.strip()}
EARLY |= {x.strip() for x in (os.getenv("MNQ_EARLY") or "").split(",") if x.strip()}
NO_TRADE_DAYS = HOLIDAYS | EARLY
WAIT_CLOSE = _flag("WAIT_CLOSE", "1")           # 16:00 ET 마감까지 대기 후 즉시 판정
WAIT_MAX_SEC = int(float(os.getenv("WAIT_MAX_SEC", "420")))   # 최대 대기(초)
ORDER_DEADLINE = int(float(os.getenv("ORDER_DEADLINE", "5")))
EXIT_DEADLINE  = int(float(os.getenv("EXIT_DEADLINE", "50")))   # v5.9 재시도 때 청산 주문 허용 (CME 17:00 ET 마감 전)  # 16:00 이후 N분 넘으면 주문 취소
LATE_STOP  = int(float(os.getenv("LATE_STOP", "90")))   # v5.4 16:00 이후 N분 지나 시작된 실행은 바로 종료
MIN_GAP    = os.getenv("MIN_GAP", "1").strip() or "1"        # 한투 분봉 간격(분)
LIVE_CLOSE = _flag("LIVE_CLOSE", "1")   # 분봉이 지연되면 한투 실시간 현재가로 당일 종가 대체
QUOTE_TEST = _flag("QUOTE_TEST", "0")   # 시세 경로만 진단하고 종료 (주문·저장 없음)

def us_dst(d=None):
    """미국 서머타임 여부 — 3월 둘째 일요일 ~ 11월 첫째 일요일"""
    d = d or datetime.utcnow()
    y = d.year
    # 3월 둘째 일요일 02:00 ET (= 07:00 UTC)
    mar = datetime(y, 3, 1)
    sundays = [i for i in range(1, 15) if datetime(y, 3, i).weekday() == 6]
    start = datetime(y, 3, sundays[1], 7)
    # 11월 첫째 일요일 02:00 ET (= 06:00 UTC)
    nsun = [i for i in range(1, 8) if datetime(y, 11, i).weekday() == 6]
    end = datetime(y, 11, nsun[0], 6)
    return start <= d < end

def et_now():
    """현재 미국 동부 시각 (서머타임 자동 반영)"""
    off = -4 if us_dst() else -5
    return datetime.now(timezone(timedelta(hours=off)))

def et_tz():
    return timezone(timedelta(hours=-4 if us_dst() else -5))

def _get_json(url, timeout=15):
    req = urllib.request.Request(url, headers={
        "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
                      "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36",
        "Accept": "application/json,text/plain,*/*",
    })
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return json.load(r)
    except urllib.error.HTTPError as e:
        body = ""
        try: body = e.read().decode("utf-8", "replace")[:200]
        except Exception: pass
        raise RuntimeError(f"HTTP {e.code} · {url[:90]} · {body}") from None

def fetch_hunter(symbol="NQ=F", days=40):
    """헌터 앱 /api/history 사용 (권장)"""
    end = (et_now() + timedelta(days=1)).strftime("%Y-%m-%d")
    start = (et_now() - timedelta(days=days)).strftime("%Y-%m-%d")
    url = (f"{HUNTER_API}/api/history?symbol={urllib.parse.quote(symbol)}"
           f"&start={start}&end={end}&_={int(time.time())}")
    d = _get_json(url)
    if d.get("error") or not d.get("bars"):
        raise RuntimeError(d.get("error", "no bars"))
    return dedup_daily([(b["date"], float(b["close"])) for b in d["bars"] if b.get("close")])

def fetch_1600(symbol="NQ=F", days=12, interval=None):
    """분봉에서 매일 16:00 ET 이전 마지막 종가만 추출 (한국 05:00 기준)
       1분봉 전용 — 실패하면 그날 판정을 건너뛰고 다음 실행에서 재시도"""
    if interval is None:
        return fetch_1600(symbol, days, "1m")   # 1분봉 전용
    end = (et_now() + timedelta(days=1)).strftime("%Y-%m-%d")
    lookback = 6                                    # 야후 1분봉은 최근 5일만 제공
    start = (et_now() - timedelta(days=lookback)).strftime("%Y-%m-%d")
    url = (f"{HUNTER_API}/api/history?symbol={urllib.parse.quote(symbol)}"
           f"&start={start}&end={end}&interval={interval}&_={int(time.time())}")
    d = _get_json(url)
    if d.get("error") or not d.get("bars"):
        raise RuntimeError(d.get("error", f"no {interval} bars"))
    by_day = {}
    for b in d["bars"]:
        et_t = b.get("etTime")
        if not et_t or b.get("close") is None:
            continue
        hh, mm = (int(x) for x in et_t.split(":"))
        mins = hh * 60 + mm
        if mins >= 16 * 60:         # 16:00 봉부터 제외 (15:59 봉이 마지막)
            continue
        day = b["date"]
        if day not in by_day or mins > by_day[day][0]:
            by_day[day] = (mins, float(b["close"]))
    globals()["_LAST_BAR_MIN"] = by_day[max(by_day)][0] if by_day else None
    globals()["_BAR_IV"] = interval
    out = [(k, v[1]) for k, v in sorted(by_day.items())]
    if len(out) < 4:
        raise RuntimeError("1분봉 부족")
    return out

def fetch_yahoo(symbol="NQ=F", days=40):
    """야후 직접 (폴백)"""
    end = int(time.time()); start = end - days*86400
    url = (f"https://query1.finance.yahoo.com/v8/finance/chart/"
           f"{urllib.parse.quote(symbol)}?period1={start}&period2={end}&interval=1d")
    d = _get_json(url)
    res = d["chart"]["result"][0]
    out = []
    for t, c in zip(res["timestamp"], res["indicators"]["quote"][0]["close"]):
        if c is None: continue
        dt = datetime.fromtimestamp(t, et_tz())
        out.append((dt.strftime("%Y-%m-%d"), float(c)))
    return dedup_daily(out)

def fetch_stooq(symbol="qqq.us", days=40):
    """Stooq CSV (야후 차단 시 폴백). NQ 선물은 없어 QQQ/^NDX만"""
    url = f"https://stooq.com/q/d/l/?s={symbol}&i=d"
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    with urllib.request.urlopen(req, timeout=15) as r:
        txt = r.read().decode()
    out = []
    for line in txt.strip().split("\n")[1:]:
        c = line.split(",")
        if len(c) >= 5:
            try: out.append((c[0], float(c[4])))
            except ValueError: pass
    return dedup_daily(out)[-days:]

def dedup_daily(bars):
    """같은 날짜가 여러 개면 마지막(가장 늦은) 값만 남긴다"""
    by = {}
    for d, c in bars:
        by[d] = c                      # 뒤에 오는 값이 덮어씀
    return [(k, by[k]) for k in sorted(by)]

def drop_intraday(bars):
    """미국 정규장 마감(16:00 ET) 전이면 당일 봉 제외 (서머타임 반영)"""
    if len(bars) < 2: return bars
    et = et_now()
    if bars[-1][0] == et.strftime("%Y-%m-%d") and et.hour < 16:
        return bars[:-1]
    return bars

def contract_symbols(code=None):
    """거래 월물의 야후 심볼 후보들"""
    code = code or active_contract()  # 예: MNQZ26
    M = {"H":"H","M":"M","U":"U","Z":"Z"}
    mth = code[-3]                    # Z
    yy  = code[-2:]                   # 26
    root_e = f"NQ{mth}{yy}"           # E-mini
    root_m = f"MNQ{mth}{yy}"          # Micro — 실제 거래 상품이라 우선
    return [f"{root_m}.CME", root_m, f"{root_e}.CME", root_e]

def ma_closes(contract, short_closes, want):
    """MA·포모 판정용 장기 종가.

    CLOSE_1600 경로는 야후 1분봉(최근 5거래일)으로 종가를 뽑기 때문에
    closes 가 4~5개뿐이다. 그 상태로는 len(closes) > ATK_MA 가 영원히
    거짓이라 공격모드가 켜지지 않는다. 부족하면 일봉으로 보강한다."""
    if len(short_closes) > want:
        return short_closes
    syms = []
    if USE_CONTRACT_SYM:
        try: syms += list(contract_symbols(contract))
        except Exception: pass
    syms += [DATA_SYMBOL, "NQ=F"]
    need_days = max(want * 2 + 20, 60)
    for sym in syms:
        for fn in (fetch_hunter, fetch_yahoo):
            try:
                b = drop_intraday(fn(sym, days=need_days))
                if len(b) > want:
                    daily = [x[1] for x in b]
                    # 최근 구간은 정확한 16:00 종가로 덮어쓴다
                    k = min(len(short_closes), len(daily))
                    if k: daily[-k:] = short_closes[-k:]
                    log(f"MA 보강: {sym} 일봉 {len(daily)}개 (1600종가 {len(short_closes)}개)")
                    return daily
            except Exception:
                continue
    log(f"⚠️ MA 보강 실패 — 종가 {len(short_closes)}개로 진행 (공격모드 판정 불가)")
    return short_closes


def get_prices(contract=None):
    """(당일종가, 전일종가, 그제종가, 날짜, 소스, 종가리스트)"""
    errs = []
    # 0-0) 한투 시세 — 실제 거래 상품과 동일 (LIVE 키가 있을 때만)
    if USE_KIS_QUOTE and KIS_KEY and KIS_SECRET:
        sym = contract or active_contract()
        # 16:00 ET(한국 05:00) 종가 — 한투 분봉
        if CLOSE_1600:
            try:
                b = kis_min_1600(sym)
                if len(b) >= 3 and b[-1][1] > 5000:
                    return b[-1][1], b[-2][1], b[-3][1], b[-1][0], f"{sym}/한투 16:00ET", [x[1] for x in b]
            except Exception as e:
                log(f"⚠️ 한투 분봉 실패 — 야후로 폴백: {str(e)[:200]}")
                errs.append(f"KIS분봉: {str(e)[:150]}")
        # 한투 일봉은 17:00 ET 정산가라 05:00 기준과 어긋남 → 폴백에서 제외

    # 0-A) 거래 월물과 동일한 심볼 우선 (롤오버 갭 원천 차단)
    if USE_CONTRACT_SYM:
        for sym in contract_symbols(contract):
            try:
                b = fetch_1600(sym) if CLOSE_1600 else drop_intraday(fetch_hunter(sym))
                if len(b) >= 3 and b[-1][1] > 5000:
                    tag = f"{sym}{' 16:00ET' if CLOSE_1600 else ''}"
                    return b[-1][1], b[-2][1], b[-3][1], b[-1][0], tag, [x[1] for x in b]
            except Exception as e:
                errs.append(f"{sym}: {str(e)[:30]}")

    # 0-B) 만기 없는 지수 (폴백)
    if CLOSE_1600:
        try:
            b = fetch_1600(DATA_SYMBOL)
            if len(b) >= 3 and b[-1][1] > 5000:
                return b[-1][1], b[-2][1], b[-3][1], b[-1][0], f"{DATA_SYMBOL} 16:00ET", [x[1] for x in b]
        except Exception as e:
            errs.append(f"1600: {e}")
    # 1) 헌터 앱 (선물 직접)
    for sym in (DATA_SYMBOL, "NQ=F"):
        try:
            b = drop_intraday(fetch_hunter(sym))
            if len(b) >= 3 and b[-1][1] > 5000:
                return b[-1][1], b[-2][1], b[-3][1], b[-1][0], f"{sym}/hunter", [x[1] for x in b]
        except Exception as e:
            errs.append(f"hunter {sym}: {e}")

    # 2) 야후 (429 대비 재시도)
    for sym in (DATA_SYMBOL, "NQ=F"):
        for attempt in range(3):
            try:
                b = drop_intraday(fetch_yahoo(sym))
                if len(b) >= 3 and b[-1][1] > 5000:
                    return b[-1][1], b[-2][1], b[-3][1], b[-1][0], f"{sym}/yahoo", [x[1] for x in b]
            except Exception as e:
                errs.append(f"yahoo {sym} #{attempt+1}: {e}")
                time.sleep(3 * (attempt + 1))

    # 3) Stooq (^NDX 지수)
    sc_ndx = float(os.getenv("NDX_SCALE", "1.0"))
    try:
        b = drop_intraday(fetch_stooq("^ndx"))
        if len(b) >= 3 and b[-1][1] > 5000:
            return (b[-1][1]*sc_ndx, b[-2][1]*sc_ndx, b[-3][1]*sc_ndx,
                    b[-1][0], "^NDX/stooq", [x[1]*sc_ndx for x in b])
    except Exception as e:
        errs.append(f"stooq ^ndx: {e}")

    # 4) QQQ × 배율
    sc = float(os.getenv("QQQ_SCALE", "41.4"))
    for fn, tag in ((fetch_hunter, "hunter"), (fetch_stooq, "stooq"), (fetch_yahoo, "yahoo")):
        try:
            b = drop_intraday(fn("qqq.us" if tag == "stooq" else "QQQ"))
            if len(b) >= 3:
                return b[-1][1]*sc, b[-2][1]*sc, b[-3][1]*sc, b[-1][0], f"QQQ×{sc}/{tag}", [x[1]*sc for x in b]
        except Exception as e:
            errs.append(f"{tag} QQQ: {e}")

    for e in errs: log("  ", e)
    raise RuntimeError(f"모든 시세 소스 실패 ({len(errs)}건)")

# ─────────── 한투 API (LIVE) ───────────
_token = {"v": None, "exp": 0}

def _open_retry(req, tries=4, timeout=15):
    """v5.9 한투 조회 — 시간 초과·연결 끊김이면 3초 쉬고 다시 (12/29 전부 timed out 사건). 주문(POST)에는 쓰지 않는다."""
    for k in range(tries):
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return json.load(r)
        except urllib.error.HTTPError:
            raise
        except Exception as e:
            if k == tries - 1:
                _kis_note("TIMEOUT", str(e)[:80])
                raise
            log(f"한투 연결 재시도 {k+1}/{tries-1}: {str(e)[:60]}")
            time.sleep(3)

def kis_token():
    if _token["v"] and time.time() < _token["exp"]:
        return _token["v"]
    body = json.dumps({"grant_type": "client_credentials",
                       "appkey": KIS_KEY, "appsecret": KIS_SECRET}).encode()
    req = urllib.request.Request(KIS_BASE + "/oauth2/tokenP", data=body,
                                 headers={"content-type": "application/json"})
    try:
        d = _open_retry(req)
    except urllib.error.HTTPError as e:
        det = ""
        try: det = e.read().decode("utf-8", "replace")[:300]
        except Exception: pass
        _kis_note("토큰", f"HTTP {e.code} {det}")
        raise RuntimeError(f"토큰발급 HTTP {e.code} · {det}") from None
    if "access_token" not in d:
        raise RuntimeError(f"토큰발급 실패 · {str(d)[:200]}")
    _token["v"] = d["access_token"]
    _token["exp"] = time.time() + 60*60*20      # 24h 유효, 20h로 보수적
    return _token["v"]

def _kis_post(path, tr_id, body):
    req = urllib.request.Request(KIS_BASE + path, data=json.dumps(body).encode(), headers={
        "content-type": "application/json; charset=utf-8",
        "authorization": f"Bearer {kis_token()}",
        "appkey": KIS_KEY, "appsecret": KIS_SECRET, "tr_id": tr_id,
    })
    with urllib.request.urlopen(req, timeout=15) as r:
        return json.load(r)

def _kis_get(path, tr_id, params):
    url = KIS_BASE + path + "?" + urllib.parse.urlencode(params)
    req = urllib.request.Request(url, headers={
        "content-type": "application/json; charset=utf-8",
        "authorization": f"Bearer {kis_token()}",
        "appkey": KIS_KEY, "appsecret": KIS_SECRET, "tr_id": tr_id,
    })
    try:
        _d = _open_retry(req)
        # 한투가 가끔 최상위를 배열로 준다 — 항상 dict 로 정규화
        if isinstance(_d, list):
            _d = next((x for x in _d if isinstance(x, dict)), {}) if _d else {}
        if not isinstance(_d, dict):
            _d = {}
        if _d.get("rt_cd") not in (None, "0"):
            _kis_note(str(_d.get("msg_cd", "")), str(_d.get("msg1", "")))
        return _d
    except urllib.error.HTTPError as e:
        body = ""
        try: body = e.read().decode("utf-8", "replace")[:300]
        except Exception: pass
        _kis_note(f"HTTP{e.code}", body)
        raise RuntimeError(f"HTTP {e.code} · {body}") from None

def kis_order(side, qty, symbol_full, price=None):
    """해외선물 주문  tr_id=OTFM3001U
       side  : 'BUY'(02) | 'SELL'(01)
       price : None이면 시장가(가격구분 2, 체결조건 2)
               값이 있으면 지정가(가격구분 1, 체결조건 6=EOD)"""
    is_mkt = price is None
    body = {
        "CANO": KIS_ACCT,
        "ACNT_PRDT_CD": KIS_PROD,
        "OVRS_FUTR_FX_PDNO": symbol_full,
        "SLL_BUY_DVSN_CD": "02" if side == "BUY" else "01",
        "FM_LQD_USTL_CCLD_DT": "",
        "FM_LQD_USTL_CCNO": "",
        "PRIC_DVSN_CD": "2" if is_mkt else "1",      # 1지정 2시장
        "FM_LIMIT_ORD_PRIC": "" if is_mkt else f"{price:.2f}",
        "FM_STOP_ORD_PRIC": "",
        "FM_ORD_QTY": str(qty),
        "FM_LQD_LMT_ORD_PRIC": "",
        "FM_LQD_STOP_ORD_PRIC": "",
        "CCLD_CNDT_CD": "2" if is_mkt else "6",      # 2시장가 6EOD지정가
        "CPLX_ORD_DVSN_CD": "0",
        "ECIS_RSVN_ORD_YN": "N",
        "FM_HDGE_ORD_SCRN_YN": "N",
    }
    return _kis_post("/uapi/overseas-futureoption/v1/trading/order", "OTFM3001U", body)

def kis_daily(symbol=None, days=30):
    """한투 해외선물 일봉 조회 — 실제 거래 상품과 100% 동일
       tr_id=HHDFC55020100 / srs_cd=MNQZ26 / exch_cd=CME"""
    sym = symbol or active_contract()
    end = et_now().strftime("%Y%m%d")
    r = _kis_get("/uapi/overseas-futureoption/v1/quotations/daily-ccnl", "HHDFC55020100", {
        "SRS_CD": sym, "EXCH_CD": "CME",
        "START_DATE_TIME": "", "CLOSE_DATE_TIME": end,
        "QRY_TP": "Q", "QRY_CNT": str(min(days, 40)),
        "QRY_GAP": "", "INDEX_KEY": "",
    })
    if r.get("rt_cd") != "0":
        raise RuntimeError(r.get("msg1", "daily-ccnl 실패"))
    rows = r.get("output2") or []
    out = []
    for x in rows:
        d = x.get("data_date") or x.get("data_dt") or ""
        c = x.get("data_close") or x.get("ovrs_nmix_prpr") or x.get("last")
        if d and c:
            try:
                out.append((f"{d[:4]}-{d[4:6]}-{d[6:8]}", float(c)))
            except ValueError:
                pass
    out = dedup_daily(out)
    if len(out) < 4:
        raise RuntimeError(f"봉 부족 ({len(out)})")
    return out

def _kis_variants():
    _et = et_now()
    _kst = datetime.utcnow() + timedelta(hours=9)
    return [
        {"START_DATE_TIME": "", "CLOSE_DATE_TIME": ""},
        {"START_DATE_TIME": "", "CLOSE_DATE_TIME": _kst.strftime("%Y%m%d")},
        {"START_DATE_TIME": "", "CLOSE_DATE_TIME": _et.strftime("%Y%m%d")},
    ]


def _kis_fetch_raw(sym, max_pages, variants=None, stop_dates=5, quiet=False):
    """한투 분봉 원시 수집 → ([(datetime, price)], 사용한 파라미터)"""
    variants = variants or _kis_variants()
    _lasterr = ""
    raw, page, used = [], 0, variants[0]

    def _is_bar(x):
        return isinstance(x, dict) and bool(x.get("data_date"))

    for _vi, _vp in enumerate(variants):
        raw, idx_key, qtp, used = [], "", "Q", _vp
        seen = set()
        for page in range(max_pages):
            _p = {"SRS_CD": sym, "EXCH_CD": "CME",
                  "QRY_TP": qtp, "QRY_CNT": "120", "QRY_GAP": MIN_GAP,
                  "INDEX_KEY": idx_key}
            _p.update(_vp)
            try:
                r = _kis_get("/uapi/overseas-futureoption/v1/quotations/inquire-time-futurechartprice",
                             "HHDFC55020400", _p)
            except Exception as e:
                r = {"rt_cd": "1", "msg1": str(e)[:120]}
            if r.get("rt_cd") != "0":
                _lasterr = r.get("msg1", "분봉 조회 실패"); break
            bars, meta = [], {}
            for _key in ("output2", "output1", "output"):
                _o = r.get(_key)
                _lst = _o if isinstance(_o, list) else ([_o] if isinstance(_o, dict) else [])
                for _x in _lst:
                    if _is_bar(_x): bars.append(_x)
                    elif isinstance(_x, dict) and not meta: meta = _x
            if not bars:
                _lasterr = _lasterr or "봉 없음"; break
            for x in bars:
                d = str(x.get("data_date") or "")
                t = str(x.get("data_time") or "").zfill(6)
                c = (x.get("data_close") or x.get("last_price") or x.get("last")
                     or x.get("close") or x.get("close_price"))
                if not (len(d) >= 8 and c):
                    continue
                try:
                    dt = datetime(int(d[:4]), int(d[4:6]), int(d[6:8]), int(t[:2]), int(t[2:4]))
                    px = float(c)
                except (ValueError, TypeError):
                    continue
                if px <= 0:
                    continue
                for div in (1, 100, 10000):
                    if 5000 < px/div < 200000:
                        px = px/div; break
                raw.append((dt, px)); seen.add(d[:8])
            if len(seen) >= stop_dates:
                break
            idx_key = str((meta or {}).get("index_key") or "")
            if not idx_key:
                break
            qtp = "P"
            time.sleep(0.2)
        if raw:
            if _vi and not quiet: log(f"분봉 조합 {_vi+1}로 성공")
            break
        if not quiet:
            log(f"분봉 조합 {_vi+1} 실패({(_lasterr or '행 부족')[:60]}) · 페이지 {page+1}")
        time.sleep(0.4)
    if not raw:
        raise RuntimeError(f"분봉 없음 ({_lasterr or '응답 비어 있음'})")
    return raw, used, page + 1


def _kis_tz_offset(raw):
    """봉 시각이 KST 면 ET 로 바꾸는 차이, ET 면 0. 최신 봉과 현재 시각을 비교해 판별."""
    latest = max(b[0] for b in raw)
    now_et = et_now().replace(tzinfo=None)
    now_kst = datetime.utcnow() + timedelta(hours=9)
    is_kst = abs((now_kst - latest).total_seconds()) < abs((now_et - latest).total_seconds())
    globals()["_KIS_TZ"] = "KST" if is_kst else "ET"
    return timedelta(hours=(13 if us_dst() else 14)) if is_kst else timedelta(0)


def _kis_build(raw, off, days):
    """원시 봉 → 날짜별 15:59 ET 종가"""
    by_day, near = {}, {}
    for dt, px in raw:
        et_dt = dt - off
        mins = et_dt.hour*60 + et_dt.minute
        if 15*60+57 <= mins <= 16*60+2:
            near.setdefault(et_dt.strftime("%Y-%m-%d"), {})[f"{et_dt:%H:%M}"] = px
        if mins >= 16*60:
            continue
        key = et_dt.strftime("%Y-%m-%d")
        if key not in by_day or mins > by_day[key][0]:
            by_day[key] = (mins, px)
    by_day = {k: v for k, v in by_day.items()
              if datetime.strptime(k, "%Y-%m-%d").weekday() < 5 and k not in HOLIDAYS}
    globals()["_KIS_NEAR"] = near
    return by_day


def kis_prefetch(sym):
    """마감 전에 과거 봉을 미리 받아둔다 (전일·그제 종가는 이미 확정이라 미리 받아도 된다).
       마감 직후엔 최신 1페이지만 받아 합치므로 판정이 수 초 안에 끝난다."""
    t0 = time.time()
    MAX_PAGES = int(float(os.getenv("KIS_MAX_PAGES", "45")))
    raw, used, pages = _kis_fetch_raw(sym, MAX_PAGES)
    off = _kis_tz_offset(raw)
    globals()["_KIS_PREFETCH"] = {"sym": sym, "raw": raw, "variant": used, "off": off}
    log(f"⚡ 사전수집 {len(raw)}봉 · {pages}페이지 · 시각={globals()['_KIS_TZ']} · {time.time()-t0:.1f}초")


def kis_min_1600(symbol=None, days=5):
    """한투 분봉에서 매일 16:00 ET 이전 마지막 종가 (tr_id=HHDFC55020400)

       사전수집이 있으면 최신 1페이지만 받아 합친다. 15:59 봉이 아직 안 올라왔으면
       3초 간격으로 다시 받는다 (최대 KIS_CLOSE_WAIT 초).
       사전수집이 없으면 전체 페이지를 받는다 (1분봉 120개 = 2시간, 3거래일 ≈ 38페이지)."""
    sym = symbol or active_contract()
    pre = globals().get("_KIS_PREFETCH")
    if pre and pre.get("sym") == sym and pre.get("raw"):
        off = pre["off"]
        wait_max = float(os.getenv("KIS_CLOSE_WAIT", "60"))
        t0 = time.time(); tries = 0
        while True:
            tries += 1
            fresh, _, _ = _kis_fetch_raw(sym, 1, variants=[pre["variant"]], quiet=True)
            merged = {dt: px for dt, px in pre["raw"]}
            merged.update({dt: px for dt, px in fresh})
            raw = sorted(merged.items())
            by_day = _kis_build(raw, off, days)
            _today = et_now().strftime("%Y-%m-%d")
            got = by_day.get(_today, (0, 0))[0] >= 15*60 + 59
            if got or FORCE_RUN or (time.time() - t0) > wait_max:
                break
            time.sleep(3)
        log(f"분봉 사전수집 + 최신 1페이지 · {tries}회 · {time.time()-t0:.1f}초 · 15:59봉 {'✅' if got else '❌'}")
    else:
        MAX_PAGES = int(float(os.getenv("KIS_MAX_PAGES", "45")))
        raw, _, pages = _kis_fetch_raw(sym, MAX_PAGES)
        off = _kis_tz_offset(raw)
        by_day = _kis_build(raw, off, days)
        log(f"분봉 {len(raw)}봉 → {len(by_day)}일 · 시각={globals().get('_KIS_TZ')} · 페이지 {pages}")

    if len(by_day) < 3:
        raise RuntimeError(f"분봉 부족 ({len(by_day)}일)")
    newest = max(by_day)
    globals()["_LAST_BAR_MIN"] = by_day[newest][0]

    # ── 분봉 지연 보정 (현재가 API) ──
    if LIVE_CLOSE and not FORCE_RUN:
        _e = et_now()
        _today = _e.strftime("%Y-%m-%d")
        _stale = by_day[newest][0] < 15*60 + 59
        if _e.hour >= 16 and _e.weekday() < 5 and (newest != _today or _stale):
            try:
                live = kis_now_price(sym)
                _hh, _mm = divmod(by_day[newest][0], 60)
                by_day[_today] = (15*60 + 59, live)
                globals()["_LAST_BAR_MIN"] = 15*60 + 59
                globals()["_LIVE_CLOSE_USED"] = live
                log(f"⚡ 분봉 지연({_hh:02d}:{_mm:02d} ET) — 실시간 현재가 {live:,.2f} 로 당일 종가 대체")
            except Exception as e:
                log(f"⚠️ 실시간 현재가 실패 — 분봉으로 진행: {str(e)[:120]}")

    return [(k, v[1]) for k, v in sorted(by_day.items())][-max(days, 3):]


def kis_now_price(symbol=None):
    """한투 해외선물 현재가  tr_id=HHDFC55010100
       분봉이 지연될 때 종가 대신 쓴다.
       한투는 가격을 100배 정수로 주는 경우가 있어 스케일을 보정한다."""
    sym = symbol or active_contract()
    r = _kis_get("/uapi/overseas-futureoption/v1/quotations/inquire-price",
                 "HHDFC55010100", {"SRS_CD": sym, "EXCH_CD": "CME"})
    if r.get("rt_cd") != "0":
        raise RuntimeError(r.get("msg1", "현재가 조회 실패"))

    def _norm(v):
        """문자열 가격을 실제 지수값으로. 100배로 오는 경우를 보정."""
        try:
            f = float(str(v).strip())
        except (TypeError, ValueError):
            return None
        if f <= 0:
            return None
        for div in (1, 100, 10000):
            x = f / div
            if 5000 < x < 200000:        # MNQ 현실 범위
                return x
        return None

    # 현재가가 담길 만한 필드를 output2 → output1 순으로 훑는다
    blocks = []
    for key in ("output2", "output1", "output"):
        o = r.get(key)
        if isinstance(o, list):
            blocks += [x for x in o if isinstance(x, dict)]
        elif isinstance(o, dict):
            blocks.append(o)

    FIELDS = ("last", "curr_pric", "prpr", "p_last", "ovrs_nmix_prpr",
              "stck_prpr", "ovrs_prpr", "trade_price")
    for b in blocks:
        for k in FIELDS:
            v = _norm(b.get(k))
            if v is not None:
                return v
    # 정규장 마감 후엔 현재가가 비고 전일 정산가만 오는 경우가 있다
    for b in blocks:
        v = _norm(b.get("prev_price"))
        if v is not None:
            raise RuntimeError(f"현재가 없음 (전일가 {v:,.2f}만 옴)")
    raise RuntimeError(f"현재가 파싱 실패: {str(blocks[:1])[:200]}")


def kis_fills():
    """당일 체결내역 조회  tr_id=OTFM3116R — 슬리피지 측정용"""
    return _kis_get("/uapi/overseas-futureoption/v1/trading/inquire-ccld", "OTFM3116R", {
        "CANO": KIS_ACCT, "ACNT_PRDT_CD": KIS_PROD,
        "CCLD_NCCS_DVSN": "02", "SLL_BUY_DVSN_CD": "%%",
        "FUOP_DVSN": "01", "CTX_AREA_FK200": "", "CTX_AREA_NK200": "",
    })

def kis_positions():
    """미결제 내역 조회  tr_id=OTFM1412R"""
    return _kis_get("/uapi/overseas-futureoption/v1/trading/inquire-unpd", "OTFM1412R", {
        "CANO": KIS_ACCT, "ACNT_PRDT_CD": KIS_PROD,
        "FUOP_DVSN": "01",                      # 01=선물
        "CTX_AREA_FK100": "", "CTX_AREA_NK100": "",
    })

def _row_qty(x):
    """미결제 수량 (한투 응답 필드 fm_ustl_qty)"""
    return int(float(x.get("fm_ustl_qty") or x.get("ustl_qty") or x.get("cblc_qty") or 0))

def _row_sign(x):
    """매도매수구분 01=매도(숏) → −1, 02=매수(롱) → +1"""
    return -1 if str(x.get("sll_buy_dvsn_cd") or "").strip() == "01" else 1

def broker_net():
    """계좌 MNQ 순보유 (롱 +, 숏 −), 평단, 응답 행 수.  조회 실패 시 예외"""
    r = kis_positions()
    if r.get("rt_cd") != "0":
        raise RuntimeError(r.get("msg1", "잔고조회 실패"))
    rows = r.get("output1") or r.get("output") or []
    if isinstance(rows, dict): rows = [rows]
    net, avg = 0, None
    for x in rows:
        code = str(x.get("ovrs_futr_fx_pdno") or x.get("pdno") or "")
        if SYMBOL not in code:
            continue
        q = _row_qty(x)
        if q <= 0:
            continue
        net += _row_sign(x) * q
        p = x.get("fm_ccld_avg_pric") or x.get("fm_ccld_pric") or x.get("avg_unpr")
        if p:
            try: avg = float(p)
            except ValueError: pass
    return net, avg, len(rows)

def _git_intra_state():
    """저장소 최신 웨이브 상태 (웨이브가 15:59:30에 푸시한 것). 로컬 파일도 그 버전으로 맞춘다"""
    import subprocess
    try:
        subprocess.run(["git", "fetch", "-q", "origin"], timeout=20, capture_output=True)
        for ref in ("origin/HEAD", "origin/main"):
            r = subprocess.run(["git", "show", f"{ref}:{INTRA_STATE_FILE}"], timeout=10,
                               capture_output=True, text=True)
            if r.returncode == 0 and r.stdout.strip():
                subprocess.run(["git", "checkout", ref, "--", INTRA_STATE_FILE], timeout=10, capture_output=True)
                return json.loads(r.stdout)
    except Exception as e:
        log("웨이브 상태 읽기 실패:", e)
    try:
        with open(INTRA_STATE_FILE, encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return None

def close_wave_leftover(local_pos, contract):
    """16:00 판정 시점에 웨이브 포지션이 계좌에 남아 있으면 봇이 먼저 청산.
       계좌 순보유 − 봇 기록 = 웨이브 기록(방향×수량)과 정확히 같을 때만 주문 (이중 청산 방지)"""
    bot_q = sum(x["qty"] for x in local_pos)
    try:
        net, _, _ = broker_net()
    except Exception as e:
        return f"⚠️ 웨이브 잔여 확인 실패(잔고 조회): {str(e)[:40]}"
    diff = net - bot_q
    if diff == 0:
        return None
    ist = _git_intra_state()
    if not ist:
        return None
    wpos, wq = int(ist.get("pos") or 0), int(ist.get("qty") or 0)
    if wpos == 0 or diff != wpos * wq:
        return None                                  # 웨이브 잔여가 아님 → 아래 동기화가 처리
    side = "BUY" if wpos < 0 else "SELL"
    ok = False
    for k in range(3):
        try:
            r = kis_order(side, wq, contract, None)
            if r.get("rt_cd") == "0":
                ok = True; break
            log(f"웨이브 잔여 청산 거부 {k+1}: {r.get('msg1')}")
        except Exception as e:
            log(f"웨이브 잔여 청산 오류 {k+1}: {str(e)[:100]}")
        time.sleep(2)
    if not ok:
        return (f"🚨🚨 웨이브 잔여 {'숏' if wpos < 0 else '롱'} {wq}계약 청산 실패 — "
                f"<b>수동 청산 필요</b> (봇 주문은 중단)")
    try:
        xp = kis_now_price(contract)
    except Exception:
        xp = float(ist.get("entry") or 0)
    e = float(ist.get("entry") or xp)
    p = (xp - e) * wpos * wq * MULT * FX
    ist["realized"] = float(ist.get("realized") or 0) + p
    ist.setdefault("trades", []).append({"d": ist.get("day"), "in": ist.get("entry_t"), "out": "16:00 봇 대리청산",
                                         "side": wpos, "q": wq, "e": e, "x": xp, "pnl": round(p)})
    ist["trades"] = ist["trades"][-200:]
    ist.update(pos=0, qty=0, entry=None, entry_t=None)
    try:
        with open(INTRA_STATE_FILE, "w", encoding="utf-8") as f:
            json.dump(ist, f, ensure_ascii=False, indent=1)
    except Exception as ex:
        log("웨이브 상태 저장 실패:", ex)
    _INTRA["v"] = ist["realized"]
    return (f"🌊 웨이브 잔여 {'숏' if wpos < 0 else '롱'} {wq}계약 봇이 먼저 청산 "
            f"{e:,.2f} → {xp:,.2f} · {p/1e4:+,.1f}만")

def sync_from_broker(local_pos):
    """한투 실제 잔고로 포지션 동기화.
       수동 매매·부분청산이 있어도 실제 계좌를 기준으로 맞춘다.
       반환: (포지션, 메시지, 주문중단여부)"""
    held, avg, _n = broker_net()
    local_q = sum(x["qty"] for x in local_pos)
    if held < 0:
        return local_pos, (f"🚨 계좌가 순숏 {held}계약 (봇 기록 롱 {local_q}) — "
                           f"웨이브/수동 숏 잔여. <b>봇 주문 중단</b>, 수동 확인 필요"), True
    if held == local_q:
        return local_pos, None, False                # 일치 — 그대로

    if held == 0:
        if local_q <= 0:
            return [], None, False
        # 정산 시간대 등에서 한투가 일시적으로 0을 줄 수 있어 몇 번 더 확인한다.
        # v5.9: 계속 0이면 손으로 정리한 것 — 기록을 비운다. 그대로 두면 MOC 매도가 숏을 새로 연다 (12/29).
        for _ in range(2):
            time.sleep(4)
            h2, _a2, _n2 = broker_net()
            if h2 != 0:
                return sync_from_broker(local_pos)
        return [], f"계좌 0계약 (3번 확인) · 봇 {local_q}계약 → 손으로 정리한 것으로 보고 기록 비움", False

    if held < local_q:
        # 실제가 적음 → 오래된 것부터 줄임
        pos = sorted(local_pos, key=lambda x: x["date"])
        need = local_q - held
        out = []
        for x in pos:
            if need <= 0: out.append(x); continue
            cut = min(x["qty"], need)
            x["qty"] -= cut; need -= cut
            if x["qty"] > 0: out.append(x)
        return out, f"계좌 {held}계약 · 봇 {local_q}계약 → 줄임", False

    # 실제가 많음 → 수동 매수로 간주, 오늘 날짜로 추가
    extra = held - local_q
    today = et_now().strftime("%Y-%m-%d")
    local_pos.append({"entry": avg or 0, "date": today, "qty": extra, "m": "def"})
    return local_pos, f"계좌 {held}계약 · 봇 {local_q}계약 → {extra}계약 추가(수동매수 추정)", False

def kis_deposit():
    """예수금 조회  tr_id=OTFM1411R"""
    return _kis_get("/uapi/overseas-futureoption/v1/trading/inquire-deposit", "OTFM1411R", {
        "CANO": KIS_ACCT, "ACNT_PRDT_CD": KIS_PROD,
        "CRCY_CD": "USD", "INQR_DT": datetime.now().strftime("%Y%m%d"),
    })

ACCT_EQ = os.getenv("ACCT_EQ", "1") not in ("0", "", "false")   # v6.0 계약수 자산 = 한투 계좌 실제 평가액

def acct_equity():
    """v6.0 한투 해외선물 계좌 총평가(USD) → 원화. 실패하면 예외.
       반환: (원화 자산, 달러, 쓴 필드)"""
    r = kis_deposit()
    if r.get("rt_cd") != "0":
        raise RuntimeError(r.get("msg1", "예수금 조회 실패"))
    rows = r.get("output") or r.get("output1") or r.get("output2") or {}
    if isinstance(rows, list):
        rows = next((x for x in rows if isinstance(x, dict) and str(x.get("crcy_cd", "USD")).upper() in ("USD", "")), rows[0] if rows else {})
    def num(k):
        try: return float(str(rows.get(k, "")).replace(",", ""))
        except ValueError: return None
    for k in ("fm_tot_asst_evlu_amt", "tot_asst_evlu_amt", "fm_tot_asst_amt", "tot_evlu_amt", "fm_prsm_tot_asst_amt"):
        v = num(k)
        if v and v > 0:
            return v * FX, v, k
    dn = num("fm_dnca_rmnd") or num("dnca_rmnd") or num("fm_tot_dncl_amt")
    if dn and dn > 0:
        pl = num("fm_fuop_evlu_pfls_amt") or num("fm_evlu_pfls_amt") or 0.0
        return (dn + pl) * FX, dn + pl, "fm_dnca_rmnd+평가손익"
    raise RuntimeError("평가액 필드 없음: " + ",".join(sorted(rows.keys()))[:200])

def third_friday(y, m):
    cnt = 0
    for d in range(1, 32):
        try: dt = datetime(y, m, d)
        except ValueError: break
        if dt.weekday() == 4:
            cnt += 1
            if cnt == 3: return dt
    return None

def contract_info():
    """(월물코드, 만기일, 남은일수) — 만기 ROLL_STOP_DAYS 이내면 다음 월물로"""
    M = {3: "H", 6: "M", 9: "U", 12: "Z"}
    now = et_now().replace(tzinfo=None)
    for y in (now.year, now.year + 1):
        for q in (3, 6, 9, 12):
            exp = third_friday(y, q)
            if not exp or exp < now:
                continue
            d2e = (exp - now).days
            if d2e > ROLL_STOP_DAYS:
                return f"{SYMBOL}{M[q]}{str(y)[2:]}", exp, d2e
    return f"{SYMBOL}Z{str(now.year)[2:]}", None, 99

def data_expiry_days():
    """데이터 소스(야후 NQ=F = 최근월물)의 만기까지 남은 일수"""
    now = et_now().replace(tzinfo=None)
    for y in (now.year, now.year + 1):
        for q in (3, 6, 9, 12):
            exp = third_friday(y, q)
            if exp and exp >= now:
                return (exp - now).days
    return 99

def days_to_expiry():
    _, exp, d = contract_info()
    return d, exp

def active_contract(held_sym=None, has_pos=False):
    """보유 포지션이 있으면 그 월물을 유지, 없으면 새 월물로 전환"""
    new_sym, exp, d2e = contract_info()
    if has_pos and held_sym:
        return held_sym          # 정리될 때까지 기존 월물 유지
    return new_sym

# ─────────── 사다리 · 증거금 ───────────
def ladder_for(total, tiers=None, order=None):
    """총 계약수를 티어에 배분"""
    t = tiers or TIERS
    o = order or LAD_ORDER
    lad = [1]*t
    if o == "front":  seq = list(range(t))
    elif o == "back": seq = list(range(t))[::-1]
    else:             seq = sorted(range(t), key=lambda a: (abs(a-(t-1)/2), a))
    extra, k = total - t, 0
    while extra > 0:
        lad[seq[k % t]] += 1; extra -= 1; k += 1
    return lad

def margin_krw():
    return MARGIN_USD * FX

def intra_realized():
    """웨이브 누적 실현손익(원). 저장소 최신본을 먼저 보고, 안 되면 로컬 파일"""
    import subprocess
    try:
        subprocess.run(["git", "fetch", "-q", "origin"], timeout=20, capture_output=True)
        r = subprocess.run(["git", "show", f"origin/HEAD:{INTRA_STATE_FILE}"], timeout=10, capture_output=True, text=True)
        if r.returncode != 0:
            r = subprocess.run(["git", "show", f"origin/main:{INTRA_STATE_FILE}"], timeout=10, capture_output=True, text=True)
        if r.returncode == 0 and r.stdout.strip():
            return float(json.loads(r.stdout).get("realized") or 0)
    except Exception:
        pass
    try:
        with open(INTRA_STATE_FILE, encoding="utf-8") as f:
            return float(json.load(f).get("realized") or 0)
    except Exception:
        return 0.0

_INTRA = {"v": None}
def intra_feed():
    if _INTRA["v"] is None:
        _INTRA["v"] = intra_realized()
    return INTRA_FEED * _INTRA["v"]

def plan_contracts(equity, unrealized=0.0, px=None):
    """자산 기준 총 계약수 결정 (백테와 동일 로직)"""
    mg = margin_krw()
    per_one = mg * (1 + BUFFER)
    if SIZE_LEV > 0 and px:
        want = max(TIERS, int(equity * SIZE_LEV // (px * MULT * FX)))   # 레버리지 고정
    else:
        gain = equity - INITIAL_CAP        # 납입금도 굴린다 (앱과 동일)
        want = TIERS + max(int(gain // PER_CONTRACT), 0) if PER_CONTRACT > 0 else TIERS
    afford = int((equity + unrealized) // per_one)
    return max(TIERS, min(want, afford)), want, afford

def room_for(equity, unrealized, held):
    """지금 더 살 수 있는 계약수 (증거금 기준)"""
    return max(0, int((equity + unrealized) // margin_krw()) - held)

# ─────────── 거래일 계산 ───────────
def biz_days(d1, d2):
    a, b, n = datetime.strptime(d1, "%Y-%m-%d"), datetime.strptime(d2, "%Y-%m-%d"), 0
    while a < b:
        a += timedelta(days=1)
        if a.weekday() < 5: n += 1
    return n

# ─────────── 시세 진단 ───────────
def quote_test():
    """한투·야후 각 경로를 따로 호출해 무엇이 되고 무엇이 안 되는지 찍는다.
       주문도 상태 저장도 하지 않는다. QUOTE_TEST=1 로 실행."""
    _et = et_now()
    out = [f"<b>🔍 시세 진단</b> <code>{BOT_VER}</code>",
           f"ET {_et.strftime('%m-%d %H:%M:%S')} · KST {datetime.now(timezone(timedelta(hours=9))).strftime('%H:%M:%S')}"]
    sym = active_contract()
    out.append(f"월물 {sym}")
    out.append("")

    # 1) 한투 토큰
    try:
        kis_token()
        out.append("✅ 한투 토큰")
    except Exception as e:
        out.append(f"❌ 한투 토큰 — {str(e)[:120]}")
        notify("\n".join(out)); return

    # 2) 한투 실시간 현재가
    try:
        p = kis_now_price(sym)
        out.append(f"✅ 한투 현재가 <b>{p:,.2f}</b>")
    except Exception as e:
        out.append(f"❌ 한투 현재가 — {str(e)[:150]}")

    # 3) 한투 분봉
    try:
        b = kis_min_1600(sym)
        lbm = globals().get("_LAST_BAR_MIN")
        hh, mm = divmod(lbm, 60) if lbm is not None else (0, 0)
        out.append(f"✅ 한투 분봉 {len(b)}일 · 최신 {b[-1][0]} {b[-1][1]:,.2f} (마지막 봉 {hh:02d}:{mm:02d} ET · 원시각 {globals().get('_KIS_TZ','?')})")
        _nr = (globals().get("_KIS_NEAR") or {}).get(b[-1][0], {})
        if _nr:
            out.append("   마감 전후 한투 봉 (ET): " + " · ".join(f"{k} {v:,.2f}" for k, v in sorted(_nr.items())))
    except Exception as e:
        out.append(f"❌ 한투 분봉 — {str(e)[:150]}")

    # 4) 한투 일봉
    try:
        d = kis_daily(sym)
        out.append(f"✅ 한투 일봉 {len(d)}일 · 최신 {d[-1][0]} {d[-1][1]:,.2f}")
    except Exception as e:
        out.append(f"❌ 한투 일봉 — {str(e)[:120]}")

    # 5) 한투 잔고
    try:
        r = kis_positions()
        out.append(f"{'✅' if r.get('rt_cd')=='0' else '❌'} 한투 잔고 · {str(r.get('msg1',''))[:40]}")
    except Exception as e:
        out.append(f"❌ 한투 잔고 — {str(e)[:120]}")

    out.append("")
    # 6) 야후 분봉
    for s2 in contract_symbols(sym)[:2]:
        try:
            b = fetch_1600(s2)
            lbm = globals().get("_LAST_BAR_MIN")
            hh, mm = divmod(lbm, 60) if lbm is not None else (0, 0)
            out.append(f"✅ 야후 {s2} {len(b)}일 · {b[-1][0]} {b[-1][1]:,.2f} (봉 {hh:02d}:{mm:02d} ET)")
            break
        except Exception as e:
            out.append(f"❌ 야후 {s2} — {str(e)[:90]}")

    notify("\n".join(out))


# ─────────── 메인 ───────────
def main():
    global PAUSE_BUY
    if QUOTE_TEST:
        quote_test()
        return
    st = load_state()
    # 같은 거래일에 두 번 실행되면 두 번째는 스킵 (cron 2개 등록 대응)
    _et = et_now()
    log(f"bot {BOT_VER} · MODE={MODE} FORCE_RUN={FORCE_RUN} PAUSE_BUY={PAUSE_BUY} "
        f"KIS={'Y' if (KIS_KEY and KIS_SECRET) else 'N'} ET={_et.strftime('%m-%d %H:%M')}")
    # ── 16:00 ET 마감까지 대기 ──
    # 04:55 KST 등 마감 직전에 시작된 실행은 정각까지 기다렸다가 바로 판정한다.
    if WAIT_CLOSE and not FORCE_RUN:
        _secs = (16*3600) - (_et.hour*3600 + _et.minute*60 + _et.second)
        if 0 < _secs <= WAIT_MAX_SEC:
            # 마감 전에 과거 봉을 미리 받아둔다 → 마감 직후엔 1페이지만 받으면 된다
            if USE_KIS_QUOTE and KIS_KEY and KIS_SECRET and CLOSE_1600:
                try:
                    kis_prefetch(active_contract(st.get("contract"), bool(st.get("positions"))))
                except Exception as e:
                    log(f"⚠️ 사전수집 실패 — 마감 후 전체 수집: {str(e)[:120]}")
                _et = et_now()
                _secs = (16*3600) - (_et.hour*3600 + _et.minute*60 + _et.second)
            log(f"16:00 ET 까지 {max(_secs,0)}초 대기 (현재 {_et.strftime('%H:%M:%S')} ET)")
            if _secs > 0:
                time.sleep(_secs + 3)      # 16:00:03 — 이후는 kis_min_1600 이 15:59봉을 재시도로 확인
            _et = et_now()
            log(f"대기 완료 — 현재 {_et.strftime('%H:%M:%S')} ET")

    INTRADAY = _et.hour < 16          # 미국 장 마감 전 = 미리보기
    _td = _et.strftime("%Y-%m-%d")
    if _td in NO_TRADE_DAYS and not FORCE_RUN:
        _kind = "휴장일" if _td in HOLIDAYS else "단축장(일찍 마감)"
        log(f"{_td} 미국 {_kind} — 판정·주문 쉼")
        if st.get("noted_off") != _td:
            st["noted_off"] = _td; save_state(st)
            notify(f"📅 {_td} 미국 {_kind} — MNQ 봇 오늘 판정·주문 쉼 (선물이 일찍 멈춰 16:00 주문이 안 들어감) · 다음 거래일에 정상 판정")
        return
    if INTRADAY and not FORCE_RUN:
        log(f"장 마감 전 ({_et.strftime('%H:%M')} ET) — 실행 스킵")
        return
    # v5.4: 마감 후 한참 지나 뒤늦게 시작된 실행(GitHub 지연 예약 등)은 토큰 발급 전에 종료
    _late0 = (_et.hour*60 + _et.minute) - 16*60
    if not FORCE_RUN and _late0 > LATE_STOP:
        log(f"마감 후 {_late0}분 경과 ({_et.strftime('%H:%M')} ET) — 늦은 실행 스킵 (토큰 발급 전 차단)")
        return
    # cron이 2개(서머타임 대응)라 같은 날 두 번 돈다 — 시세 조회(토큰 발급) 전에 차단
    if not FORCE_RUN:
        _last = st.get("last_date")
        if _last and _last == _et.strftime("%Y-%m-%d"):
            log(f"{_last} 이미 처리됨 — 중복 실행 스킵 (사전 차단)")
            return

    pos = sorted(st["positions"], key=lambda x: x["date"])
    _pos0 = st.get("positions", [])
    _held_sym = st.get("contract")
    CONTRACT = active_contract(_held_sym, bool(_pos0))
    px, p1, p2, today, src, closes = get_prices(CONTRACT)
    if len(closes) >= 3 and (px == p1 or p1 == p2):
        log(f"⚠️ 종가 중복 의심: {px}/{p1}/{p2}")

    # ── 마감 봉 완성 검사 ──
    # 04:59 봉(15:59 ET)을 종가로 쓰므로 15:59 봉이 있으면 확정이다.
    _lbm = globals().get("_LAST_BAR_MIN")
    if not FORCE_RUN and "16:00ET" in src and _lbm is not None and _lbm < 15*60+59:
        _hh, _mm = divmod(_lbm, 60)
        msg = (f"⏳ <b>종가 미확정</b> — 마지막 봉 {_hh:02d}:{_mm:02d} ET "
               f"(15:59 미완성) · 다음 실행 대기")
        log(msg.replace("<b>","").replace("</b>",""))
        return

    # ── 시세 신선도 검사 ──
    # 마감 직후 실행인데 데이터 제공처가 아직 당일 일봉을 안 올렸으면
    # 어제 종가로 잘못 판정하게 된다 → 그런 날은 건너뛰고 다음 실행을 기다린다
    if not FORCE_RUN:
        _etd = _et.strftime("%Y-%m-%d")
        if today != _etd:
            _gap = (datetime.strptime(_etd, "%Y-%m-%d") - datetime.strptime(today, "%Y-%m-%d")).days
            if _gap >= 1 and _et.weekday() < 5:      # 평일인데 하루 이상 뒤처짐
                msg = (f"⏳ <b>시세 미갱신</b> — 조회된 종가가 {today} "
                       f"(오늘 {_etd}) · 판정 건너뜀")
                log(msg.replace("<b>","").replace("</b>",""))
                notify(msg)
                return

    # 같은 거래일을 이미 처리했으면 중복 실행 방지 (cron 2개 대응)
    if st.get("last_date") == today and not FORCE_RUN:
        log(f"{today} 이미 처리됨 — 중복 실행 스킵")
        return

    buy_thr  = flr(min(p1, p2) * (1 - BUY_PCT/100))    # 방어: 전일·그제
    # MA·포모 판정은 장기 종가가 필요 — 1분봉 기반이면 일봉으로 보강
    _want = max(ATK_MA, FOMO_DAYS + 1) if ATK_ON else FOMO_DAYS + 1
    mac = ma_closes(CONTRACT, closes, _want)
    # v5.7 고점 가드 — 백테와 같이 "전일 종가 vs 전일까지 DD_LB일 최고 종가"
    dd_on, dd_pct, dd_hi = False, None, None
    if DD_CUT > 0:
        try:
            ddc = ma_closes(CONTRACT, closes, DD_LB + 1)
            win = ddc[-(DD_LB + 1):-1]
            if len(win) >= min(DD_LB, 60):
                dd_hi = max(win)
                dd_pct = win[-1] / dd_hi - 1
                dd_on = dd_pct <= -DD_CUT + 1e-12
            else:
                log(f"⚠️ 고점 가드: 일봉 {len(win)}개뿐 — 판정 생략")
        except Exception as e:
            log(f"⚠️ 고점 가드 계산 실패: {str(e)[:80]}")
    # v5.8 이동평균 쉬기 — 전일 종가가 MA_PAUSE일 평균 아래면 신규 매수만 쉼 (백테 maCut 쉬기와 동일, 보유분 청산·웨이브는 그대로)
    ma_pause = False
    if MA_PAUSE > 0 and not PAUSE_BUY:
        try:
            mpc = ma_closes(CONTRACT, closes, MA_PAUSE + 1)
            win2 = mpc[-(MA_PAUSE + 1):-1]
            if len(win2) >= MA_PAUSE:
                ma_v = sum(win2) / len(win2)
                ma_pause = win2[-1] < ma_v
                log(f"MA{MA_PAUSE} 쉬기: 전일 {win2[-1]:,.2f} vs MA {ma_v:,.2f} → {'쉼' if ma_pause else '정상'}")
            else:
                log(f"⚠️ MA{MA_PAUSE} 쉬기: 일봉 {len(win2)}개뿐 — 판정 생략")
        except Exception as e:
            log(f"⚠️ MA{MA_PAUSE} 쉬기 계산 실패: {str(e)[:80]}")
    if ma_pause:
        PAUSE_BUY = True
    # 추세 판정 (전일 종가 > MA)
    is_atk = False
    sma = None
    if ATK_ON and len(mac) > ATK_MA:
        sma = sum(mac[-(ATK_MA+1):-1]) / ATK_MA
        is_atk = p1 > sma
    atk_thr = cel(p1 * (1 + ATK_BUY/100)) if is_atk else None
    contract = CONTRACT

    lines = [f"<b>🎯 MNQ {MODE}</b> <code>{BOT_VER}</code>" + (" <i>(테스트)</i>" if FORCE_RUN else ""),
             f"{src} · {today} 종가 <b>{px:,.2f}</b>"
             + ("  ⚡실시간" if globals().get("_LIVE_CLOSE_USED") else ""),
             f"월물 {contract} · 보유 {len(pos)}/{TIERS}티어", ""]
    _newsym = contract_info()[0]
    if _newsym != CONTRACT:
        lines.append(f"🔄 <b>{_newsym}로 전환 대기</b> — 보유분 정리 후 자동 전환")

    # ── 운용 스위치 ──
    if PAUSE_ALL:
        lines.append("⏸️ <b>전체 중단</b> (PAUSE_ALL=1) — 판정·주문 없음")
        if pos:
            lines.append(f"보유 {sum(x['qty'] for x in pos)}계약 유지 중")
        notify("\n".join(lines))
        return

    # ── LIVE: 실제 잔고와 동기화 (수동 개입 반영) ──
    _block = False
    if MODE == "LIVE" and KIS_KEY and KIS_SECRET:
        wmsg = close_wave_leftover(pos, contract)
        if wmsg:
            lines.append(wmsg)
            if "실패" in wmsg and "🚨" in wmsg:
                _block = True
            time.sleep(2)
        try:
            pos, msg, blk = sync_from_broker(pos)
            _block = _block or blk
            if msg:
                lines.append(f"🔄 <b>잔고 동기화</b> — {msg}")
                st["positions"] = pos
                st["step"] = len(pos)
        except Exception as e:
            lines.append(f"⚠️ 잔고 조회 실패: {str(e)[:40]} — 계좌를 모르면 주문 안 함, 다음 실행에서 다시")
            _block = True
    if _block:
        lines.append("⛔ <b>이번 실행 주문 없음</b> — 계좌 확인 후 다음 실행에서 다시")
        notify("\n".join(lines))
        st["retry"] = today          # v5.9 다음 실행이 늦어도 청산은 내게
        save_state(st)
        return

    # ── 조건 판정 (종가 기준) → 충족분만 시장가 주문 ──
    moc = [x for x in pos if biz_days(x["date"], today) >= HOLD_DAYS]
    orders = []

    if CLOSE_ALL and pos:
        for x in pos:
            orders.append(("MOC", x["qty"], f"전량청산 지시 · {x['date']} 진입 {x['entry']:,.2f}"))
        lines.append("🛑 <b>전량 청산</b> (CLOSE_ALL=1)")
        moc = list(pos)

    if moc:
        # MOC 있는 날: MOC만 청산 (다른 매도 없음)
        for x in moc:
            orders.append(("MOC", x["qty"],
                           f"{x['date']} 진입 {x['entry']:,.2f} · {biz_days(x['date'],today)}일 경과"))
    else:
        # 익절 조건 충족한 티어만
        for i, x in enumerate(pos):
            pct = ATK_SELL if x.get("m") == "atk" else SELL_PCT
            sp = cel(x["entry"] * (1 + pct/100))
            if px >= sp:
                orders.append(("SELL", x["qty"],
                               f"T{i+1} 진입 {x['entry']:,.2f} → 기준 {sp:,.2f} 충족"))

    # ── 자본 · 계약수 계산 (백테와 동일) ──
    equity = TOTAL_PAID + st.get("realized", 0.0) + intra_feed()   # 웨이브 누적 수익의 INTRA_FEED만큼 반영
    held   = sum(x["qty"] for x in pos)
    unreal = sum((px - x["entry"]) * MULT * x["qty"] * FX for x in pos)
    # v6.0 계좌 실제 평가액(평가손익·웨이브·수동매매·입금 모두 들어 있음)으로 계약수를 정한다. TOTAL_PAID 갱신 필요 없음
    _eq_src = "장부"
    if ACCT_EQ and MODE == "LIVE" and KIS_KEY and KIS_SECRET:
        try:
            _ae, _usd, _fld = acct_equity()
            if _ae < equity * 0.3 or _ae > equity * 3 + 5e7:
                lines.append(f"⚠️ 계좌 평가액 {_ae/1e4:,.0f}만이 장부 {equity/1e4:,.0f}만과 너무 달라 장부 사용 ({_fld})")
            else:
                equity, unreal, _eq_src = _ae, 0.0, f"계좌 ${_usd:,.0f}"
                st["acct_eq"] = round(_ae); st["acct_eq_date"] = today
        except Exception as e:
            if st.get("acct_eq"):
                equity, unreal, _eq_src = float(st["acct_eq"]), 0.0, f"계좌(지난값 {st.get('acct_eq_date','')})"
            lines.append(f"⚠️ 계좌 평가액 조회 실패: {str(e)[:60]}")
    lines.append(f"🏦 자산 기준: {_eq_src}")
    # v6.1 CME 시세 신청 만료 알림 (연장하면 GitHub 변수 CME_SUB_END 날짜만 바꾸면 됨)
    try:
        _end = datetime.strptime(os.getenv("CME_SUB_END", "2027-01-31"), "%Y-%m-%d").date()
        _dl = (_end - datetime.now(timezone(timedelta(hours=9))).date()).days
        if _dl <= 7:
            lines.append(f"📅 <b>한투 CME 시세 신청 {'만료됨' if _dl < 0 else f'만료 D-{_dl}'}</b> ({_end}) — 연장 후 변수 CME_SUB_END 갱신")
    except Exception:
        pass
    total_q, want_q, afford_q = plan_contracts(equity, unreal, px)
    total_q0 = total_q
    if dd_on:
        total_q = max(TIERS, int(total_q * DD_MULT + 0.5))
    lad = ladder_for(total_q)
    # 사이클 내 매수 횟수(step) — 포지션이 완전히 비면 0으로 리셋
    step = st.get("step", len(pos))
    if not pos: step = 0
    # 백테와 동일: 오늘 매도가 먼저 처리된다. 오늘 전량 청산되면 사이클이 끝나므로
    # 같은 날 매수는 T1 자리(공격 가능)로 본다.
    _sell_q = sum(q for tag, q, _m in orders if tag in ("SELL", "MOC"))
    if held and _sell_q >= held:
        step = 0
    tier_idx = step
    want_buy = lad[tier_idx] if tier_idx < len(lad) else 0
    room = room_for(equity, unreal, held)
    buy_qty = min(want_buy, room)

    # ── 마진콜선 — 지수가 몇 % 빠지면 부분청산이 시작되는지 ──
    mg_one    = margin_krw()
    net_eq    = equity + unreal
    maint_one = mg_one * 0.91
    notional  = held * px * MULT * FX if held else 0.0
    room_krw  = net_eq - held * maint_one
    mc_pct    = (room_krw / notional * 100) if notional > 0 else None
    low_margin = (net_eq < mg_one)
    short_of   = mg_one - net_eq

    # 매수 조건 (만기 임박 시 신규 중단)
    # 실제 거래 중인 월물의 만기까지 남은 일수
    def _sym_days(sym):
        M={"H":3,"M":6,"U":9,"Z":12}
        try:
            q=M[sym[-3]]; y=2000+int(sym[-2:])
            e=third_friday(y,q)
            return (e - et_now().replace(tzinfo=None)).days if e else 99
        except Exception: return 99
    d2e = _sym_days(CONTRACT)
    exp_dt = None
    # 판정 데이터가 만기 없는 지수면 데이터 롤오버 차단 불필요
    d2e_data = 99 if DATA_SYMBOL.startswith("^") else data_expiry_days()
    roll_block = (d2e <= HOLD_DAYS + 2) or (d2e_data <= HOLD_DAYS + 1) or PAUSE_BUY
    # ── 포모 부스트 판정 ──
    # 전일까지 FOMO_DAYS 일 연속 상승했고, T1을 공격으로 진입하면 계약을 배수로
    # closes[-1] = 오늘 종가이므로 전일까지를 보려면 [-2]부터 센다
    up_run = 0
    if FOMO_DAYS > 0 and len(mac) >= FOMO_DAYS + 2:
        for _k in range(2, FOMO_DAYS + 2):
            if mac[-_k] > mac[-_k-1]: up_run += 1
            else: break
    fomo_hot = FOMO_DAYS > 0 and up_run >= FOMO_DAYS

    use_atk = is_atk and step == 0            # T1 자리에서만 공격
    if use_atk:
        hit = px >= atk_thr; thr_show = atk_thr; mode_tag = "공격"
        # 양방향: 공격 미충족이면 같은 날 방어 조건도 본다 (T1 자리 한정)
        if not hit and ATK_BOTH and px <= buy_thr:
            use_atk = False
            hit = True; thr_show = buy_thr; mode_tag = "방어"
    else:
        hit = px <= buy_thr; thr_show = buy_thr; mode_tag = "방어"
    # 포모는 공격 진입으로 확정된 뒤에만 적용
    if fomo_hot and use_atk:
        want_buy = int(want_buy * FOMO_MULT)
        buy_qty = min(want_buy, room)

    if step < TIERS and hit and not roll_block and buy_qty > 0:
        sign = "≥" if use_atk else "≤"
        tag = f" [{mode_tag}]" if ATK_ON else ""
        memo = f"T{step+1}{tag} · 종가 {px:,.2f} {sign} 기준 {thr_show:,.2f}"
        if fomo_hot and use_atk:
            memo += f" · 🔥 포모 {up_run}일연속 ×{FOMO_MULT:g}"
        if buy_qty < want_buy:
            memo += f" · 증거금 부족 {want_buy}→{buy_qty}계약"
        orders.append(("BUY", buy_qty, memo))
    elif step < TIERS and hit and not roll_block and buy_qty == 0:
        lines.append(f"⚠️ <b>매수 조건 충족 · 증거금 부족으로 스킵</b>")
    elif roll_block and step < TIERS and hit:
        if PAUSE_BUY: why = (f"{MA_PAUSE}일선 아래 — 봇 쉼" if ma_pause else "신규 매수 중단 설정 (PAUSE_BUY=1)")
        elif d2e_data <= HOLD_DAYS+1: why = f"데이터 월물 만기 D-{d2e_data}"
        else: why = f"거래 월물 만기 D-{d2e}"
        lines.append(f"⚠️ <b>{why} — 신규 매수 중단</b> (조건은 충족했음)")

    # 데이터 롤오버 경고
    if d2e_data <= HOLD_DAYS + 1:
        lines.append(f"🔄 <b>데이터 롤오버 구간</b> (NQ=F 월물 만기 D-{d2e_data}) — 신호 신뢰도 낮음")

    # 만기 임박 경고
    if roll_block and pos:
        lines.append(f"🔴 <b>만기 D-{d2e} — 보유 {len(pos)}티어 정리 필요</b>")

    # 출력
    lines.append(f"자산 <b>{equity/1e4:,.0f}만</b> · 구성 {'·'.join(map(str,lad))} ({total_q}계약)"
                 + (f" · 여유 {room}계" if room < 99 else ""))
    # 현재 설정 한 줄 — Variables가 제대로 들어갔는지 매일 눈으로 확인
    lines.append((f"⚙️ 레버리지 {SIZE_LEV:g}배 (1계약 {px*MULT*FX/1e4:,.0f}만) · " if SIZE_LEV > 0 else
                  f"⚙️ 복리 {PER_CONTRACT/1e4:,.0f}만 · 기준선 {INITIAL_CAP/1e4:,.0f}만 · ")
                 + f"{BUY_PCT}/{SELL_PCT} · {HOLD_DAYS}일 · {TIERS}티어")
    if DD_CUT > 0 and dd_pct is not None:
        if dd_on:
            lines.append(f"🧯 <b>고점 가드 발동</b> — {DD_LB}일 고점 {dd_hi:,.0f} 대비 {dd_pct*100:+.1f}% "
                         f"(기준 −{DD_CUT*100:g}%) → 계약 ×{DD_MULT:g} ({total_q0}→{total_q})")
        else:
            lines.append(f"🧯 고점 대비 {dd_pct*100:+.1f}% (가드 −{DD_CUT*100:g}%에서 계약 ×{DD_MULT:g})")
    if _INTRA["v"]:
        lines.append(f"🌊 웨이브 누적 {_INTRA['v']/1e4:+,.0f}만 · {INTRA_FEED*100:.0f}% 반영 {intra_feed()/1e4:+,.0f}만")
    if mc_pct is not None:
        icon = "🚨" if mc_pct < 4 else ("⚠️" if mc_pct < 7 else "🛡️")
        lines.append(f"{icon} 마진콜선 <b>-{mc_pct:.1f}%</b> · {held}계약 · "
                     f"여유 {room_krw/1e4:,.0f}만")
    if low_margin:
        lines.append(f"🚨 <b>증거금 부족</b> — 순자산 {net_eq/1e4:,.0f}만 < 1계약 {mg_one/1e4:,.0f}만")
        lines.append(f"   <b>{short_of/1e4:,.0f}만원 입금하면 재개</b>")
    if PAUSE_BUY:
        lines.append(f"⏸️ <b>{MA_PAUSE}일선 아래 — 봇 신규 매수 쉼</b> (보유분은 정상 청산, 웨이브는 그대로)" if ma_pause else "⏸️ <b>신규 매수 중단 중</b> (보유분은 정상 청산)")
    if is_atk:
        lines.append(f"📈 <b>상승 추세</b> (MA{ATK_MA} {sma:,.2f} · 전일 {p1:,.2f}) — T1 "
                     + ("양방향" if ATK_BOTH else "공격모드"))
        lines.append(f"기준가 · T1 매수 <code>{atk_thr:,.2f}</code> 이상 (공격)")
        if ATK_BOTH:
            lines.append(f"        T1 매수 <code>{buy_thr:,.2f}</code> 이하 (방어)")
        lines.append(f"        T2~ 매수 <code>{buy_thr:,.2f}</code> 이하 (방어)")
    elif ATK_ON and sma is not None:
        lines.append(f"🛡 <b>하락 추세</b> (MA{ATK_MA} {sma:,.2f} · 전일 {p1:,.2f}) — 방어모드")
        lines.append(f"기준가 · 매수 <code>{buy_thr:,.2f}</code> 이하")
    else:
        lines.append(f"기준가 · 매수 <code>{buy_thr:,.2f}</code> 이하")
    if pos and not moc:
        for i, x in enumerate(pos):
            _pct = ATK_SELL if x.get("m")=="atk" else SELL_PCT
            _d = biz_days(x["date"], today)
            _left = HOLD_DAYS - _d
            if _left <= 0:   _dd = " <b>오늘 MOC</b>"
            elif _left == 1: _dd = " <i>(내일 MOC)</i>"
            else:            _dd = f" <i>(D+{_d}, {_left}일 남음)</i>"
            lines.append(f"      T{i+1} 매도 <code>{cel(x['entry']*(1+_pct/100)):,.2f}</code> 이상{_dd}")
    lines.append("")

    # ── v5.2 상쇄 계획 ──
    _sell_tot = sum(q for t, q, _m in orders if t in ("SELL", "MOC"))
    _buy_tot  = sum(q for t, q, _m in orders if t == "BUY")
    net_q = min(_sell_tot, _buy_tot) if NET_ORDERS else 0
    plan = []
    _left = net_q
    for t, q, m_ in orders:
        if t in ("SELL", "MOC"):
            k = min(q, _left); _left -= k
            plan.append((t, q - k, k, m_))
    _left = net_q
    for t, q, m_ in orders:
        if t == "BUY":
            k = min(q, _left); _left -= k
            plan.append((t, q - k, k, m_))

    if orders:
        lines.append("<b>🔔 시장가 주문</b>")
        for typ, q, memo in orders:
            tag = {"BUY":"🟢 매수","SELL":"🟣 매도","MOC":"🟡 MOC"}[typ]
            lines.append(f"{tag} × {q}계약")
            lines.append(f"    <i>{memo}</i>")
        if net_q:
            _real = [f"{'매수' if t=='BUY' else '매도'} {rq}" for t, rq, mq, _m in plan if rq]
            lines.append(f"🔁 <b>{net_q}계약 상쇄</b> — 실제 주문: {', '.join(_real) if _real else '없음 (보유 유지)'}")
    elif PAUSE_BUY or PAUSE_ALL or roll_block:
        lines.append("✋ <b>주문 없음</b> (중단 설정)")
    else:
        lines.append("✋ <b>조건 미충족 — 주문 없음</b>")

    # 평가손익
    if pos:
        un = sum((px - x["entry"]) * MULT * x["qty"] for x in pos)
        held = sum(x["qty"] for x in pos)
        lines += ["", f"보유 {held}계약 · 평가 <b>${un:,.0f}</b>",
                  f"증거금 ${held*MARGIN_USD:,.0f}"]

    # 매달 1일 납입 리마인더
    if datetime.now(timezone(timedelta(hours=9))).day <= 3 and not ACCT_EQ:
        lines.append(f"\n💰 <i>이번 달 납입했으면 TOTAL_PAID 갱신 (현재 {TOTAL_PAID/1e4:,.0f}만)</i>")

    # ── 주문 마감 시각 검사 ──
    # 종가 직후에만 체결해야 백테와 맞는다. 지연되면 주문을 포기한다.
    _now = et_now()
    _late = (_now.hour*60 + _now.minute) - 16*60
    if orders and not FORCE_RUN and _late > ORDER_DEADLINE and st.get("retry") == today and _late <= EXIT_DEADLINE:
        # v5.9 앞 실행에서 주문·잔고 조회가 실패해 다시 도는 중 — 청산만 늦게라도 내고 매수는 건너뜀
        _skipb = [o for o in plan if o[0] == "BUY" and o[1]]
        plan = [o for o in plan if o[0] != "BUY" or not o[1]]
        lines.append(f"\n🔁 <b>재시도</b> {_now:%H:%M} ET — 청산만 주문" + (" (매수는 마감 지나 건너뜀)" if _skipb else ""))
    elif orders and not FORCE_RUN and _late > ORDER_DEADLINE:
        lines.append(f"\n⛔ <b>주문 취소</b> — {_now:%H:%M} ET "
                     f"(마감 {ORDER_DEADLINE}분 초과) · 종가 괴리로 실제 주문 스킵")
        # v5.3: 상쇄분은 주문이 필요 없으므로 늦어도 장부에는 반영한다 (같은 종가 익절·재진입 = 백테와 동일)
        if not (net_q and MODE == "LIVE"):
            notify("\n".join(lines))
            return
        lines.append(f"🔁 상쇄분 {net_q}계약은 주문 없이 장부만 반영 (종가 익절 → 같은 종가 재진입)")
        plan = [(t, 0, mq, m_) for t, rq, mq, m_ in plan if mq]

    notify("\n".join(lines))

    # ③ 실행
    if MODE == "LIVE":
        if not (KIS_KEY and KIS_SECRET and KIS_ACCT):
            notify("⚠️ LIVE인데 API 키가 없음 — 주문 생략")
            return
        results = []

        def _book(typ, q):
            """체결(또는 상쇄)된 수량을 장부에 반영 — 매수는 오늘 종가로 새 티어, 매도는 실현손익 누적"""
            if typ == "BUY":
                _m = "atk" if use_atk else "def"
                # v5.6 상쇄분과 실제 주문분이 같은 티어로 들어오면 한 줄로 합침 (같은 날·같은 종가·같은 모드)
                for y in pos:
                    if y["date"] == today and y["entry"] == px and y.get("m") == _m:
                        y["qty"] += q
                        return
                pos.append({"entry": px, "date": today, "qty": q, "m": _m})
                return
            # 판 티어를 즉시 정리하고 실현손익을 누적한다.
            # (다음 실행의 잔고 동기화만 믿으면 sync 실패 시 유령 포지션이 남는다)
            if typ == "MOC":
                cand = [y for y in pos if biz_days(y["date"], today) >= HOLD_DAYS]
            else:
                cand = [y for y in pos
                        if px >= cel(y["entry"] * (1 + (ATK_SELL if y.get("m")=="atk" else SELL_PCT)/100))]
            need = q
            for y in sorted(cand, key=lambda a: a["date"]):
                if need <= 0: break
                cut = min(y["qty"], need)
                pnl_krw = (px - y["entry"]) * MULT * cut * FX
                st["realized"] = st.get("realized", 0.0) + pnl_krw
                st.setdefault("history", []).append({
                    "entry": y["entry"], "date": y["date"], "qty": cut,
                    "m": y.get("m","def"), "exit": px, "exit_date": today,
                    "pnl_krw": pnl_krw, "reason": typ + ("·상쇄" if _netting else "")})
                y["qty"] -= cut; need -= cut
            pos[:] = [y for y in pos if y["qty"] > 0]

        # ── v5.2 상쇄: 같은 날 매도와 매수가 겹치면 겹친 수량은 주문하지 않는다 ──
        # 같은 종가에 팔고 다시 사는 것과 결과가 같으므로 장부만 처리하고, 차이만 실제 주문.
        for typ, rq, mq, memo in plan:
            _netting = mq > 0
            if mq:
                _book(typ, mq)
            if rq:
                _netting = False
                try:
                    side = "BUY" if typ == "BUY" else "SELL"
                    r = kis_order(side, rq, contract, None)   # 전부 시장가
                    ok = r.get("rt_cd") == "0"
                    results.append(f"{'✅' if ok else '❌'} {typ} {rq}계약 · {r.get('msg1','')[:40]}")
                    log(f"{typ} {rq}계약 →", r.get("rt_cd"), r.get("msg1"))
                    if ok:
                        _book(typ, rq)
                except Exception as e:
                    results.append(f"❌ {typ} 실패: {e}")
                    log(f"주문 실패 {typ}:", e)
        if net_q:
            results.append(f"🔁 매도·매수 {net_q}계약 상쇄 — 주문 없이 보유 유지 (익절 후 같은 종가 재진입으로 기록)")
        if results:
            time.sleep(3)
            slip_lines = []
            try:
                fr = kis_fills()
                if fr.get("rt_cd") == "0":
                    frows = fr.get("output") or fr.get("output1") or []
                    if not isinstance(frows, list): frows = [frows]
                    for fx in frows:
                        fp = fx.get("ccld_prc") or fx.get("avg_prc") or fx.get("ft_ccld_prc")
                        sb = fx.get("sll_buy_dvsn_cd") or ""
                        if not fp: continue
                        try: fpv = float(fp)
                        except ValueError: continue
                        if fpv <= 0: continue
                        d = fpv - px
                        side = "매수" if sb == "02" else ("매도" if sb == "01" else "")
                        slip_lines.append(
                            f"📊 {side} 체결 <code>{fpv:,.2f}</code> · 판정 <code>{px:,.2f}</code> "
                            f"· 슬리피지 <b>{d:+.2f}pt</b>")
            except Exception as e:
                log("체결 조회 실패:", e)
            msg = "<b>주문 결과</b>\n" + "\n".join(results)
            if slip_lines: msg += "\n\n" + "\n".join(slip_lines)
            notify(msg)
        # 잔고로 포지션 동기화
        try:
            held, _a, _n = broker_net()
            log(f"잔고 확인: 순보유 {held}계약")
        except Exception as e:
            log("잔고 조회 실패:", e)
        st["positions"] = pos
        st["step"] = 0 if not pos else step + (1 if any(o[0]=="BUY" for o in orders) else 0)
        # ★ 복리의 핵심 — 실현손익을 반영해 자산을 갱신한다.
        #    이게 없으면 equity 가 TOTAL_PAID 에 고정돼 want 가 영원히 TIERS 다.
        st["equity"] = st["acct_eq"] if (ACCT_EQ and st.get("acct_eq_date") == today) else TOTAL_PAID + st.get("realized", 0.0) + intra_feed()
        if any(r.startswith("❌") for r in results):
            # v5.9 주문 실패 → 오늘을 끝난 것으로 적지 않는다. 다음 실행(06:08·06:12 KST)이 잔고를 다시 보고 청산을 다시 낸다
            st["retry"] = today
            notify(f"🔁 주문 실패분은 다음 실행에서 다시 시도 (청산은 16:{EXIT_DEADLINE:02d} ET 까지)")
        else:
            st["last_date"] = today
            st.pop("retry", None)
        st["contract"] = CONTRACT if pos else None
        st["cfg"] = {"buy_pct": BUY_PCT, "sell_pct": SELL_PCT, "hold": HOLD_DAYS,
                     "tiers": TIERS, "per": PER_CONTRACT/1e4, "lev": SIZE_LEV, "lad": LAD_ORDER,
                     "margin_usd": MARGIN_USD, "fx": FX, "buffer": BUFFER*100,
                     "paid": TOTAL_PAID/1e4, "icap": INITIAL_CAP/1e4,
                     "atk_on": ATK_ON, "atk_mode": ATK_MODE, "atk_ma": ATK_MA, "atk_buy": ATK_BUY,
                     "atk_sell": ATK_SELL, "fomo_days": FOMO_DAYS, "fomo_mult": FOMO_MULT,
                     "dd_cut": DD_CUT, "dd_mult": DD_MULT, "dd_lb": DD_LB, "dd_on": dd_on,
                     "dd_pct": None if dd_pct is None else round(dd_pct*100, 2)}
        st["quote"] = {"px": px, "p1": p1, "p2": p2, "date": today, "src": src,
                       "buy_thr": buy_thr, "contract": CONTRACT,
                       "total_q": total_q, "want": want_q, "afford": afford_q}
        if FORCE_RUN:
            log("FORCE_RUN — 상태 저장 생략 (테스트)")
        else:
            save_state(st)
    else:
        # PAPER: 조건 충족분을 종가에 체결한 것으로 기록
        for typ, q, memo in orders:
            if typ in ("MOC", "SELL"):
                x = moc.pop(0) if typ == "MOC" else next(
                    (y for y in pos if px >= cel(y["entry"]*(1+SELL_PCT/100))), None)
                if x and x in pos:
                    pnl = (px - x["entry"]) * MULT * x["qty"] * FX   # 원화 (LIVE와 단위 통일)
                    st["realized"] += pnl
                    st["history"].append({**x, "exit": px, "exit_date": today,
                                          "pnl": pnl, "reason": typ})
                    pos.remove(x)
            elif typ == "BUY":
                pos.append({"entry": px, "date": today, "qty": q, "m": "atk" if use_atk else "def"})
        st["positions"] = pos
        st["step"] = 0 if not pos else step + (1 if any(o[0]=="BUY" for o in orders) else 0)
        st["equity"] = TOTAL_PAID + st["realized"] + intra_feed()
        st["last_date"] = today
        st["contract"] = CONTRACT if pos else None
        st["cfg"] = {"buy_pct": BUY_PCT, "sell_pct": SELL_PCT, "hold": HOLD_DAYS,
                     "tiers": TIERS, "per": PER_CONTRACT/1e4, "lev": SIZE_LEV, "lad": LAD_ORDER,
                     "margin_usd": MARGIN_USD, "fx": FX, "buffer": BUFFER*100,
                     "paid": TOTAL_PAID/1e4, "icap": INITIAL_CAP/1e4,
                     "atk_on": ATK_ON, "atk_mode": ATK_MODE, "atk_ma": ATK_MA, "atk_buy": ATK_BUY,
                     "atk_sell": ATK_SELL, "fomo_days": FOMO_DAYS, "fomo_mult": FOMO_MULT,
                     "dd_cut": DD_CUT, "dd_mult": DD_MULT, "dd_lb": DD_LB, "dd_on": dd_on,
                     "dd_pct": None if dd_pct is None else round(dd_pct*100, 2)}
        st["quote"] = {"px": px, "p1": p1, "p2": p2, "date": today, "src": src,
                       "buy_thr": buy_thr, "contract": CONTRACT,
                       "total_q": total_q, "want": want_q, "afford": afford_q}
        if FORCE_RUN:
            log("FORCE_RUN — 상태 저장 생략 (테스트)")
        else:
            save_state(st)
        log(f"누적 실현 {st['realized']/1e4:,.0f}만 · 거래 {len(st['history'])}건")

if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        notify(f"❌ 봇 오류: {e}")
        raise
