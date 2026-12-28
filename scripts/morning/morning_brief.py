#!/usr/bin/env python3
"""
朝の分析（東京の朝）v1.03 — 自前データだけで、9ペアの「今日の地図」をつくる。
手順は ops/MORNING_BRIEF.md。出力（out.*）はリポジトリに入れない（保有中・口座の情報を含むため）。

使うデータ（すべて自前。TradingView のデータは使わない）
  FXDaily-Levels : intraday.json / h1-bars.json / latest.json / mtf-feed.json / risk.json /
                   rates.json / economic-calendar.json / daytrade-plan.json / daytrade/log.csv /
                   mtf/ny-daily-<ペア>.csv
  CFTC-COT       : cot-feed.json / cot-release-schedule.txt（公表予定表。scripts/release_schedule.py の写し）
  FX-Options-Levels : levels.csv（非公開）
  エントリー記録（任意）: 保有中の行を JSON にしたもの（--positions）

出力
  --out-json : 計算結果（Claude が返事を書くときに読む）
  --out-md   : そのまま返事に使える表（Markdown）
  --out-rows : 「朝の分析」タブに追記する行（ヘッダーと同じ並び）
  --out-push : 通知用の要点（3〜5行）
  --mode auto: 定期タスク用。デイトレ点検（7:40）と重なる「指標」「デイトレプラン」の節を短くする

売買の判断はしない。向き・位置・幅などの事実だけを出す。
"""
import argparse
import csv
import datetime as dt
import json
import math
import os
import re
import sys
import unicodedata
from zoneinfo import ZoneInfo

VERSION = "1.06"
JST = ZoneInfo("Asia/Tokyo")
NY = ZoneInfo("America/New_York")
PAIRS = ["USDJPY", "EURUSD", "GBPUSD", "AUDUSD", "NZDUSD", "USDCAD", "USDCHF", "EURGBP", "EURJPY"]
COT_SLUG = {"USDJPY": "usdjpy", "EURUSD": "eurusd", "GBPUSD": "gbpusd", "AUDUSD": "audusd", "EURJPY": "eurjpy"}
DOW = "月火水木金土日"
ZONE_JA = {"above_R2": "R2より上", "R1_to_R2": "R1〜R2", "Pivot_to_R1": "ピボット〜R1",
           "S1_to_Pivot": "S1〜ピボット", "S2_to_S1": "S2〜S1", "below_S2": "S2より下"}
SWING_JA = {"Swing Main Candidate": "本命", "Conditional Swing Candidate": "条件付き",
            "Counter-trend Caution": "逆行に注意", "No Swing / Excluded": "対象外", "Insufficient Data": "データ不足"}


def align_ja(a):
    if not a:
        return ""
    if a == "0/3":
        return "0/3（向きなし）"   # 「0/3」だけだとシートが日付と読むため
    return a.replace(" Up", " 上").replace(" Down", " 下").replace("Mixed", "まちまち")

# 「朝の分析」タブの見出し（列の並び）。エントリー記録と同じ名前の項目は、同じ見出しにしてある
HEADERS = [
    "日付", "記録日時", "曜日", "ペア", "現在値", "現在値の時刻", "前日終値", "前日終値から（pips）",
    "週明けの窓（pips）", "向き 1時間足", "向き 4時間足", "向き 日足", "MTF 月足", "MTF 週足", "MTF 日足",
    "MTF 一致", "MTF スイング区分", "ATR 1時間足pips", "ATR 4時間足pips", "ADR20 pips", "当日の値幅消化率%", "ピボットの位置",
    "ピボット", "R1", "S1", "週σの中の位置（σ）", "週の上限1σ", "週の下限1σ", "週の上限2σ", "週の下限2σ",
    "週の値幅÷±1σの幅（%）", "COT 投機筋の偏り（パーセンタイル）", "COT 投機筋の向き", "COT 4週の勢い",
    "COT 締め日", "VIX", "VIX 1年の順位%", "日米2年金利差", "今日の重要指標", "デイトレプランの候補",
    "データの注意", "本人の見立て", "メモ", "版",
    # v1.02 で追加（AS〜AX）。既存の列を動かさないため、版の後ろに足す
    "日足の形", "日足 値幅÷ATR", "4時間足の形", "日足の並び（高値・安値）", "4時間足の並び（高値・安値）", "前日高安との位置",
]


# COT の公表予定。2026-12-16 から週2回公表になり、CFTC-COT が取り込むのは金曜公表の「水曜締め」の分だけ
COT_SEMIWEEKLY_FIRST_RELEASE = dt.date(2026, 12, 16)
COT_READY_UTC_HOUR = 21       # 公表（米東部15:30）を確実に過ぎた時刻（UTC）。CFTC-COT と同じ
COT_FALLBACK_MAX_DAYS = 14    # 予定表が使えないときは、締め日がこの日数より古ければ ⚠


# ---------------------------------------------------------------- COT の公表予定表
def load_cot_releases(path):
    """CFTC-COT の scripts/release_schedule.py にある公表予定表（_SCHEDULE_TEXT の文字）を読む。
    コードは実行しない。戻り値は [(公表日, 水曜締めの金曜公表か), ...]。読めなければ空。"""
    try:
        with open(path, encoding="utf-8") as f:
            src = f.read()
    except (OSError, UnicodeDecodeError):
        return []
    m = re.search(r'^_SCHEDULE_TEXT\s*=\s*"""(.*?)"""', src, re.M | re.S)
    if not m:
        return []
    out = {}
    for raw in m.group(1).splitlines():
        parts = unicodedata.normalize("NFKC", raw).split("#", 1)[0].split()
        if not parts:
            continue
        try:
            year, month = (int(x) for x in parts[0].split("-"))
        except ValueError:
            continue
        for tok in parts[1:]:
            try:
                d = dt.date(year, month, int(tok.rstrip("*")))
            except (ValueError, OverflowError):   # 打ち間違いの大きすぎる数でも朝の分析は止めない
                continue
            # * は祝日の繰り下げ。金曜公表は月曜（または火曜）にずれる。水曜公表（月曜締め）は数えない
            days = (0, 1) if tok.endswith("*") else (4,)
            out.setdefault(d, d >= COT_SEMIWEEKLY_FIRST_RELEASE and d.weekday() in days)   # 重複は最初の1つ（CFTC-COT と同じ）
    return sorted(out.items())


def cot_expected_date(releases, now):
    """now の時点で公表済みのはずの、最新の水曜締め。予定表が使えない（空・範囲外）ときは None。"""
    def ready(d):
        return dt.datetime(d.year, d.month, d.day, COT_READY_UTC_HOUR, tzinfo=dt.timezone.utc)

    if not releases or now > ready(releases[-1][0]):
        return None
    due = [d for d, wed in releases if wed and ready(d) <= now]
    if not due:
        return None
    d = due[-1]
    return d - dt.timedelta(days=(d.weekday() - 2) % 7)


# ---------------------------------------------------------------- 小さな道具
def pip_of(sym):
    return 0.01 if sym.endswith("JPY") else 0.0001


def digits_of(sym):
    return 3 if sym.endswith("JPY") else 5


def rnd(v, d=1):
    if v is None or (isinstance(v, float) and (math.isnan(v) or math.isinf(v))):
        return None
    return round(v, d)


def fmt(v, d=1, sign=False):
    if v is None:
        return "—"
    if abs(v) < 0.5 * 10 ** (-d):
        v = 0.0   # 「-0.00」と出さない
    s = f"{v:+.{d}f}" if sign else f"{v:.{d}f}"
    return s


def dget(o, k):
    """o[k] が dict ならそれを、無い・null・ほかの型なら {} を返す（v1.04：JSON の一部が null でも止まらないため）"""
    v = o.get(k) if isinstance(o, dict) else None
    return v if isinstance(v, dict) else {}


def lget(o, k):
    """o[k] が list ならそれを、無い・null・ほかの型なら [] を返す"""
    v = o.get(k) if isinstance(o, dict) else None
    return v if isinstance(v, list) else []


def load_json(path):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return None


def parse_iso(s):
    if not s:
        return None
    try:
        s = s.replace("Z", "+00:00")
        d = dt.datetime.fromisoformat(s)
        if d.tzinfo is None:
            d = d.replace(tzinfo=JST)
        return d
    except Exception:
        return None


def jst_naive(s):
    """'YYYY-MM-DD HH:MM'（日本時間）→ aware datetime"""
    return dt.datetime.strptime(s, "%Y-%m-%d %H:%M").replace(tzinfo=JST)


def server_time(d):
    """MT4 のサーバー時刻（ニューヨーク時刻＋7時間）を、タイムゾーンなしで返す"""
    ny = d.astimezone(NY).replace(tzinfo=None)
    return ny + dt.timedelta(hours=7)


def jst_of_server(st):
    """サーバー時刻（NY＋7時間・タイムゾーンなし）→ 日本時間の 'MM/DD HH:MM'"""
    ny = (st - dt.timedelta(hours=7)).replace(tzinfo=NY)
    return ny.astimezone(JST).strftime("%m/%d %H:%M")


def ema_series(values, n):
    """MT4 の iMA(MODE_EMA) と同じ形：最初の値から始め、2/(n+1) で更新する"""
    out = []
    a = 2.0 / (n + 1)
    e = None
    for v in values:
        e = v if e is None else e + a * (v - e)
        out.append(e)
    return out


def atr_sma(bars, n=14):
    """MT4 の iATR と同じ形：真の値幅（TR）の単純平均。bars は確定足（古い→新しい）"""
    if len(bars) < n + 1:
        return None
    trs = []
    for i in range(1, len(bars)):
        h, l, pc = bars[i]["h"], bars[i]["l"], bars[i - 1]["c"]
        trs.append(max(h - l, abs(h - pc), abs(l - pc)))
    return sum(trs[-n:]) / n


def trend(closes):
    """エントリー記録（TradeJournal）と同じ物差し。
    上＝終値＞EMA20＞EMA50 かつ EMA20 が3本前より上／下＝その逆／それ以外は横"""
    if len(closes) < 60:
        return ""
    e20 = ema_series(closes, 20)
    e50 = ema_series(closes, 50)
    c, a, b, ap = closes[-1], e20[-1], e50[-1], e20[-4]
    if c > a > b and a > ap:
        return "上"
    if c < a < b and a < ap:
        return "下"
    return "横"


def h4_from_h1(h1):
    """1時間足を MT4 と同じ区切り（サーバー時刻 0・4・8…時＝NYクローズ起点）で4時間足にまとめる。
    最後の、まだ4本そろっていない（形成中の）足は除く"""
    buckets = []
    for b in h1:
        st = server_time(jst_naive(b["time_jst"]))
        key = st.replace(hour=st.hour - st.hour % 4, minute=0)
        if buckets and buckets[-1]["key"] == key:
            x = buckets[-1]
            x["h"] = max(x["h"], b["h"]); x["l"] = min(x["l"], b["l"]); x["c"] = b["c"]; x["n"] += 1
        else:
            buckets.append({"key": key, "o": b["o"], "h": b["h"], "l": b["l"], "c": b["c"], "n": 1})
    if not h1:
        return []
    last_end = server_time(jst_naive(h1[-1]["time_jst"])) + dt.timedelta(hours=1)
    return [x for x in buckets if x["key"] + dt.timedelta(hours=4) <= last_end]


def candle_shape(bars, i, atr):
    """確定足 bars[i] の形（上から順に、最初に当てはまったもの）。
    包み足：前の足と色が逆で、実体が前の足の実体を包む（前より大きい）。前の足が十字線のときは包み足にしない
    はらみ足：高値・安値とも前の足の範囲の内側
    十字線：実体が値幅の10%以下
    上ヒゲ（下ヒゲ）が長い：ヒゲが値幅の50%以上、かつ実体の2倍以上
    大陽線・大陰線：実体が値幅の70%以上、かつ値幅が ATR14 の1.2倍以上
    それ以外：陽線・陰線"""
    if i < 1 or i >= len(bars):
        return ""
    b, p = bars[i], bars[i - 1]
    o, h, l, c = b["o"], b["h"], b["l"], b["c"]
    rng = h - l
    if rng <= 0:
        return "値動きなし"
    body = abs(c - o)
    up = h - max(o, c)
    dn = min(o, c) - l
    bull = c > o
    pbull = p["c"] > p["o"]
    pbody = abs(p["c"] - p["o"])
    prng = p["h"] - p["l"]
    if (bull != pbull and prng > 0 and pbody / prng > 0.10 and body > pbody
            and max(o, c) >= max(p["o"], p["c"]) and min(o, c) <= min(p["o"], p["c"])):
        return "陽の包み足" if bull else "陰の包み足"
    if h <= p["h"] and l >= p["l"]:
        return "はらみ足"
    if body / rng <= 0.10:
        if up / rng >= 0.5:
            return "十字線（上ヒゲが長い）"
        if dn / rng >= 0.5:
            return "十字線（下ヒゲが長い）"
        return "十字線"
    if up / rng >= 0.5 and up >= 2 * body:
        return "上ヒゲが長い"
    if dn / rng >= 0.5 and dn >= 2 * body:
        return "下ヒゲが長い"
    if body / rng >= 0.70 and atr and rng >= 1.2 * atr:
        return "大陽線" if bull else "大陰線"
    return "陽線" if bull else "陰線"


def swing_structure(bars, k=2):
    """高値・安値の並び。山＝前後 k 本より高い足の高値、谷＝前後 k 本より安い足の安値（確定したものだけ）。
    直近の山2つ・谷2つを比べる。返り値：(ラベル, 直近の山, 直近の谷)"""
    n = len(bars)
    highs, lows = [], []
    for i in range(k, n - k):
        hh = bars[i]["h"]
        if hh > max(x["h"] for x in bars[i - k:i]) and hh >= max(x["h"] for x in bars[i + 1:i + k + 1]):
            highs.append(i)
        ll = bars[i]["l"]
        if ll < min(x["l"] for x in bars[i - k:i]) and ll <= min(x["l"] for x in bars[i + 1:i + k + 1]):
            lows.append(i)
    if len(highs) < 2 or len(lows) < 2:
        return "", None, None
    hup = bars[highs[-1]]["h"] > bars[highs[-2]]["h"]
    lup = bars[lows[-1]]["l"] > bars[lows[-2]]["l"]
    if hup and lup:
        lab = "上昇（高↑安↑）"
    elif not hup and not lup:
        lab = "下降（高↓安↓）"
    else:
        lab = "まちまち（高" + ("↑" if hup else "↓") + "安" + ("↑" if lup else "↓") + "）"
    return lab, bars[highs[-1]]["h"], bars[lows[-1]]["l"]


def week_monday_jst(now):
    """その週の月曜の日付（JST の日付で。土日は前の週）。FX-Options-Levels の週のキー"""
    d = now.astimezone(JST).date()
    back = d.weekday()  # 月=0
    return d - dt.timedelta(days=back)


def week_start_server(now):
    """今週の始まり（サーバー時刻の月曜 0:00 ＝ NY の日曜 17:00）"""
    st = server_time(now)
    monday = (st - dt.timedelta(days=st.weekday())).replace(hour=0, minute=0, second=0, microsecond=0)
    return monday


def prev_business_day(d):
    d = d - dt.timedelta(days=1)
    while d.weekday() >= 5:
        d -= dt.timedelta(days=1)
    return d


# ---------------------------------------------------------------- 本体
def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--data", required=True, help="フィードを置いたフォルダ")
    ap.add_argument("--positions", help="エントリー記録の保有中の行（JSON の配列。見出し→値）")
    ap.add_argument("--now", help="現在時刻（ISO。試験用）")
    ap.add_argument("--out-json", required=True)
    ap.add_argument("--out-md", required=True)
    ap.add_argument("--out-rows", required=True)
    ap.add_argument("--out-push", help="通知用の要点（3〜5行）の書き出し先")
    ap.add_argument("--mode", default="chat", choices=["chat", "auto"], help="auto＝定期タスク用（重なる節を短くする）")
    ap.add_argument("--long-hold-note", default="", help="長期保有の行に添える一言（例：年末に処理予定）")
    a = ap.parse_args()

    now = parse_iso(a.now) if a.now else dt.datetime.now(JST)
    now = now.astimezone(JST)
    today = now.date()
    D = a.data
    notes = []      # 全体の注意
    fresh = []      # データの鮮度（表示用）

    intraday = load_json(os.path.join(D, "intraday.json"))
    h1 = load_json(os.path.join(D, "h1-bars.json"))
    daily = load_json(os.path.join(D, "latest.json"))
    mtf = load_json(os.path.join(D, "mtf-feed.json"))
    risk = load_json(os.path.join(D, "risk.json"))
    rates = load_json(os.path.join(D, "rates.json"))
    cal = load_json(os.path.join(D, "economic-calendar.json"))
    plan = load_json(os.path.join(D, "daytrade-plan.json"))
    cot = load_json(os.path.join(D, "cot-feed.json"))

    # ---- 鮮度
    def age_min(s):
        t = parse_iso(s)
        return None if not t else (now - t).total_seconds() / 60

    def add_fresh(name, ok, text):
        fresh.append({"name": name, "ok": ok, "text": text})
        if not ok:
            notes.append(f"{name}：{text}")

    if intraday:
        m = age_min(intraday.get("as_of"))
        add_fresh("現在値", m is not None and m <= 40,
                  f"{parse_iso(intraday['as_of']).strftime('%m/%d %H:%M')}（{int(m)}分前）" if m is not None else "時刻なし")
    else:
        add_fresh("現在値", False, "読めません")
    if h1:
        m = age_min(h1.get("as_of"))
        _u = lget(dget(h1, "pairs"), "USDJPY")
        last = str((_u[-1] if isinstance(_u[-1], dict) else {}).get("time_jst") or "?") if _u else "?"
        add_fresh("1時間足", m is not None and m <= 75, f"最後の確定足 {last[5:]}（{int(m)}分前に更新）" if m is not None else "時刻なし")
    else:
        add_fresh("1時間足", False, "読めません")
    exp_session = prev_business_day(today)   # 月曜なら金曜（日足の更新は火〜土の朝だけ）
    if daily:
        sd = daily.get("sessionDate")
        ok = sd == exp_session.isoformat()
        add_fresh("日足の節目", ok, f"{sd} の日足" + ("" if ok else f"（{exp_session.isoformat()} の分のはず。まだ更新されていない）"))
    else:
        add_fresh("日足の節目", False, "読めません")
    if mtf:
        ok = mtf.get("status") == "ok" and mtf.get("data_base_date") == exp_session.isoformat()
        add_fresh("MTF判定", ok, f"{mtf.get('data_base_date')} まで・{mtf.get('status')}")
    if cal:
        ok = cal.get("date") == today.isoformat()
        add_fresh("指標カレンダー", ok, f"{cal.get('date')} の分" + ("" if ok else "（今日の分ではない）"))
    else:
        add_fresh("指標カレンダー", False, "読めません")
    if rates:
        r_jp, r_us = dget(rates, "jp2y"), dget(rates, "us2y")
        jp, us = r_jp.get("date"), r_us.get("date")
        ok = bool(r_jp.get("fresh")) and bool(r_us.get("fresh"))
        why = [f"{nm}2年は前回の値のまま" for nm, x in (("米", r_us), ("日", r_jp)) if x and not x.get("fresh")]
        if rates.get("spread") is None:
            why.append("金利差は出せない")
        add_fresh("日米2年金利", ok, f"米 {us}・日 {jp}" + (f"（{'・'.join(why)}）" if why else ""))

    # ---- σ（今週）
    wk = week_monday_jst(now).isoformat()
    sigma = {}
    try:
        with open(os.path.join(D, "levels.csv"), encoding="utf-8") as f:
            for r in csv.DictReader(f):
                if r["date"] == wk:
                    sigma[r["symbol"]] = {k: float(r[k]) for k in ("upper2", "upper1", "lower1", "lower2")}
        add_fresh("週σ", bool(sigma), f"{wk} の週" + ("" if sigma else "（この週の行がない）"))
    except Exception:
        add_fresh("週σ", False, "levels.csv が読めません")

    # ---- COT
    cot_date = None
    if cot:
        cot_date = dget(dget(dget(cot, "symbols"), "usdjpy"), "latest").get("date")
        try:
            cd = dt.date.fromisoformat(str(cot_date))
        except ValueError:
            cd = None
            cot_date = None
        # 入っているはずの締め日は公表予定表から決める（祝日で公表が無い週・月曜にずれる週を待たない）
        exp_cot = cot_expected_date(load_cot_releases(os.path.join(D, "cot-release-schedule.txt")), now)
        if cd is None:
            add_fresh("COT", False, "締め日が読めません")
        elif exp_cot is None:
            ok = (today - cd).days <= COT_FALLBACK_MAX_DAYS
            add_fresh("COT", ok, f"{cot_date} 締め" + ("（公表予定表が使えないため、古さだけを確認）" if ok
                      else f"（{(today - cd).days}日前の分。公表予定表が使えないため、古さだけを確認）"))
        else:
            ok = cd >= exp_cot
            add_fresh("COT", ok, f"{cot_date} 締め" + ("" if ok else f"（{exp_cot.isoformat()} 締めの分はまだ入っていない）"))

    # ---- 地合い
    sent = dget(intraday, "sentiment")
    vix = dget(sent, "VIX")
    vixr = dget(risk, "vix")
    market = {
        "vix": vix.get("value"), "vix_chg_pct": vix.get("changePct"),
        "vix_rank": vixr.get("rank_pct"), "vix_rank_date": vixr.get("date"),
        "vix_count_le": vixr.get("count_le"), "vix_window": vixr.get("window"),
        "dxy": dget(sent, "DXY").get("value"), "dxy_chg_pct": dget(sent, "DXY").get("changePct"),
        "us10y": dget(sent, "US10Y").get("value"), "us10y_chg": dget(sent, "US10Y").get("change"),
        "us500_chg_pct": dget(sent, "US500").get("changePct"),
    }
    if rates:
        # v1.04：米（または日）の値が取れない日は、rates.json の spread・change_5d が null で来る（rates の設計どおり）。
        # 12/2 はここで止まった。null なら金利差は空欄（AL 列）、out.md は「差 —」にする。
        market["us2y"] = dget(rates, "us2y").get("value")
        market["jp2y"] = dget(rates, "jp2y").get("value")
        sp = dget(rates, "spread")
        market["spread"] = sp.get("value"); market["spread_date"] = sp.get("date")
        market["spread_5d_bp"] = dget(dget(rates, "change_5d"), "spread").get("value_bp")
        jd = dget(rates, "judgment")
        market["rates_judgment"] = jd.get("label")
        market["rates_judgment_reason"] = jd.get("reason")

    # ---- 指標（今日）
    events = []
    if cal and cal.get("date") == today.isoformat():
        for e in lget(cal, "events"):
            if not isinstance(e, dict) or not e.get("time_jst"):
                continue
            events.append({"time": e["time_jst"], "ccy": e.get("currency"), "impact": e.get("impact"),
                           "event": e.get("event"), "forecast": e.get("forecast"), "previous": e.get("previous"),
                           "passed": parse_iso(e["datetime_jst"]) <= now if e.get("datetime_jst") else False})

    # ---- デイトレプラン（今日）
    dplan = {"plan_date": None, "run": None, "order_ok": None, "rows": [], "rejections": None, "banners": []}
    if plan:
        dplan.update({"plan_date": plan.get("plan_date"), "run": plan.get("run"), "order_ok": plan.get("order_ok"),
                      "banners": plan.get("banners") or [],
                      "rejections": dget(plan, "summary").get("rejections_text"),
                      "designs": [d.get("generated_at") for d in lget(plan, "designs") if isinstance(d, dict)]})
    try:
        with open(os.path.join(D, "log.csv"), encoding="utf-8") as f:
            rows = [r for r in csv.DictReader(f) if r["plan_date"] == today.isoformat()]
        latest = {}
        for r in rows:
            k = (r["setup"], r["symbol"], r["side"], r["entry_low"], r["entry_high"])
            if r["run"] in ("design", "design-b"):
                latest.setdefault(k, {}).update({"design": r})
            else:
                latest.setdefault(k, {}).update({"status": r})
        for k, v in latest.items():
            d = v.get("design")
            if not d:
                continue
            s = v.get("status") or {}
            if s.get("reached") == "取消(再設計)":
                continue   # 作り直された案は出さない（新しい案が別の行で出る）
            dplan["rows"].append({
                "setup": d["setup"], "symbol": d["symbol"], "side": "買い" if d["side"] == "buy" else "売り",
                "entry": f"{d['entry_low']}〜{d['entry_high']}", "sl_a": d["sl_a"], "tp_a": d["tp_a"],
                "sl_b": d["sl_b"], "tp_b": d["tp_b"], "rr_a": d["rr_a"], "rr_b": d["rr_b"],
                "expires": d["expires_at"][11:16], "generated": d["generated_at"][11:16],
                "state": s.get("reached") or "（設計のまま）",
            })
    except Exception:
        pass
    if dplan["plan_date"] != today.isoformat():
        notes.append(f"デイトレプラン：今日（{today.isoformat()}）の分がまだない（最新 {dplan['plan_date']}）")

    # ---- ペアごと
    week_srv = week_start_server(now)
    pairs_out = []
    rows_out = []
    for sym in PAIRS:
        pip = pip_of(sym); dg = digits_of(sym)
        p_note = []
        it = dget(dget(intraday, "pairs"), sym)
        dl = dget(dget(daily, "pairs"), sym)
        price = it.get("price")
        bars = [b for b in lget(dget(h1, "pairs"), sym) if isinstance(b, dict)]
        closes = [b["c"] for b in bars]
        t_h1 = trend(closes)
        atr_h1 = atr_sma(bars)
        h4 = h4_from_h1(bars)
        t_h4 = trend([b["c"] for b in h4])
        atr_h4 = atr_sma(h4)
        if len(h4) < 60:
            p_note.append("4時間足の本数不足")
        # 日足（NY17時区切り）
        dbars = []
        try:
            with open(os.path.join(D, f"ny-daily-{sym}.csv"), encoding="utf-8") as f:
                for r in csv.DictReader(f):
                    dbars.append({"d": r["date_ny"], "o": float(r["open"]), "h": float(r["high"]),
                                  "l": float(r["low"]), "c": float(r["close"])})
        except Exception:
            p_note.append("日足CSVなし")
        t_d1 = trend([b["c"] for b in dbars])
        # ローソク足（直近の確定足の形・高値安値の並び）
        d_atr = atr_sma(dbars)
        d_shape = candle_shape(dbars, len(dbars) - 1, d_atr) if len(dbars) >= 2 else ""
        d_rng_atr = ((dbars[-1]["h"] - dbars[-1]["l"]) / d_atr) if (dbars and d_atr) else None
        h4_shape = candle_shape(h4, len(h4) - 1, atr_h4) if len(h4) >= 2 else ""
        h4_last = h4[-1]["key"] if h4 else None
        d_struct, d_sh, d_sl = swing_structure(dbars[-120:])
        h4_struct, h4_sh, h4_sl = swing_structure(h4[-120:])
        prev_close = dl.get("prevClose")
        from_prev = (price - prev_close) / pip if (price is not None and prev_close) else None
        # 前日高安との位置（今日のセッションの高安と比べる）
        # v1.03：今日のセッション（サーバー時刻 0時＝NY17時から）の高値・安値は、前日高安（latest.json）とそろう
        # 1時間足（Twelve Data の time_series・確定足）と、今の値でつくる。intraday.json の today_high・today_low
        # （Twelve Data の quote の当日の値）は1時間足と合わないことがあるので使わない（11/30 9:50 は、EURGBP が
        # 1時間足では前日の範囲内なのに quote の安値では「下抜け」、USDJPY の quote の高値 159.71 に対し1時間足は 159.599。
        # 合わない理由は確かめていない）。
        # v1.02 は intraday の session_date（中身は「前のセッションの日付」）を「＞」で比べていたため、AX 列が毎回空だった。
        # latest.json がまだ前々日のまま（朝の更新前）なら比べない。
        pos_prev = ""
        st_now = server_time(now)
        prev_sess = str(dl.get("sessionDate") or "")
        today_sess = bool(st_now.weekday() < 5 and prev_sess == prev_business_day(st_now.date()).isoformat())
        t_bars = [b for b in bars if server_time(jst_naive(b["time_jst"])).date() == st_now.date()] if today_sess else []
        it_asof = parse_iso((intraday or {}).get("as_of"))
        px_ok = price is not None and it_asof is not None and server_time(it_asof).date() == st_now.date()
        t_hs = [b["h"] for b in t_bars] + ([price] if px_ok else [])
        t_ls = [b["l"] for b in t_bars] + ([price] if px_ok else [])
        if today_sess and t_hs and dl.get("prevHigh") and dl.get("prevLow"):
            above = max(t_hs) > dl["prevHigh"]
            below = min(t_ls) < dl["prevLow"]
            pos_prev = "両方を抜けた" if (above and below) else ("前日高値を上抜け" if above else ("前日安値を下抜け" if below else "前日の範囲内"))
        # 週明けの窓（月曜だけ）：今週最初の1時間足の始値 − 金曜の終値
        gap = None
        wk_bars = [b for b in bars if server_time(jst_naive(b["time_jst"])) >= week_srv]
        if now.weekday() == 0 and wk_bars and dbars:
            gap = (wk_bars[0]["o"] - dbars[-1]["c"]) / pip
        # MTF
        m = next((x for x in lget(mtf, "symbols") if isinstance(x, dict) and x.get("symbol") == sym), {})
        mm, mw, md = (m.get("monthly") or {}).get("direction"), (m.get("weekly") or {}).get("direction"), (m.get("daily") or {}).get("direction")
        # σ
        sg = sigma.get(sym)
        s_pos = s_used = None
        if sg and price is not None:
            c = (sg["upper1"] + sg["lower1"]) / 2; s = (sg["upper1"] - sg["lower1"]) / 2
            s_pos = (price - c) / s if s > 0 else None
            # v1.03：今週の値幅は、今週の1時間足（確定足）と今の値だけでつくる（intraday の today_high・today_low は1時間足と合わないことがあるので使わない）
            hs = [b["h"] for b in wk_bars] + [price]
            ls = [b["l"] for b in wk_bars] + [price]
            hi, lo = max(hs), min(ls)
            s_used = (hi - lo) / (sg["upper1"] - sg["lower1"]) * 100
        # COT
        cslug = COT_SLUG.get(sym)
        cst = None
        if cot and cslug and dget(dget(cot, "symbols"), cslug):
            v = dget(dget(cot, "symbols"), cslug)
            stt = dget(v, "state")
            up = stt.get("side") == "long"
            bias = {"extreme": "極端", "biased": "偏りあり", "neutral": "中立"}.get(stt.get("bias"), "")
            cst = {"pct": stt.get("percentile_all"), "side": ("上昇方向" if up else "下落方向") + (f"（{bias}）" if bias else ""),
                   "mom": stt.get("momentum_label"), "week": dget(v, "weekly_move").get("judgment"),
                   "date": dget(v, "latest").get("date")}
        # 指標（このペアの通貨）
        ccy = {sym[:3], sym[3:]}
        ev_here = [e for e in events if e["ccy"] in ccy]
        ev_text = " / ".join(f"{e['time']} {e['ccy']} {e['event']}{'★' if e['impact'] == 'High' else ''}" for e in ev_here) or "なし"
        plan_here = [r for r in dplan["rows"] if r["symbol"] == sym]
        plan_text = " / ".join(f"型{r['setup']} {r['side']} {r['entry']}（{r['state']}）" for r in plan_here) or "なし"

        po = {
            "symbol": sym, "price": price, "price_digits": dg, "prev_close": prev_close,
            "from_prev": rnd(from_prev), "gap": rnd(gap),
            "trend_h1": t_h1, "trend_h4": t_h4, "trend_d1": t_d1,
            "mtf_m": mm, "mtf_w": mw, "mtf_d": md, "mtf_align": align_ja(m.get("alignment_score")),
            "mtf_swing": SWING_JA.get(m.get("swing_status"), m.get("swing_status") or ""),
            "atr_h1": rnd(atr_h1 / pip if atr_h1 else None), "atr_h4": rnd(atr_h4 / pip if atr_h4 else None),
            "adr20": dl.get("adr20Pips"), "adr_used_pct": it.get("adr_used_pct"),
            "zone": ZONE_JA.get(it.get("price_zone"), it.get("price_zone")),
            "pivot": dl.get("pivot"), "r1": dl.get("r1"), "s1": dl.get("s1"),
            "prev_high": dl.get("prevHigh"), "prev_low": dl.get("prevLow"),
            "sigma": sg, "sigma_pos": rnd(s_pos, 2), "sigma_used": rnd(s_used, 0),
            "to_u1": rnd((sg["upper1"] - price) / pip) if sg and price else None,
            "to_l1": rnd((price - sg["lower1"]) / pip) if sg and price else None,
            "cot": cst, "events": ev_here, "plan": plan_here, "notes": p_note,
            "d_shape": d_shape, "d_date": dbars[-1]["d"] if dbars else None, "d_rng_atr": rnd(d_rng_atr, 2),
            "h4_shape": h4_shape, "h4_srv": h4_last.strftime("%m/%d %H:%M") if h4_last else None,
            "h4_jst": jst_of_server(h4_last) if h4_last else None,
            "d_struct": d_struct, "d_swing_high": d_sh, "d_swing_low": d_sl,
            "h4_struct": h4_struct, "h4_swing_high": h4_sh, "h4_swing_low": h4_sl,
            "pos_prev": pos_prev,
        }
        pairs_out.append(po)
        rows_out.append([
            today.isoformat(), now.strftime("%Y-%m-%d %H:%M") + " JST", DOW[now.weekday()], sym,
            price, (parse_iso((intraday or {}).get("as_of")) or now).strftime("%H:%M"), prev_close,
            po["from_prev"], po["gap"] if po["gap"] is not None else "",
            t_h1, t_h4, t_d1, mm or "", mw or "", md or "", po["mtf_align"] or "", po["mtf_swing"],
            po["atr_h1"], po["atr_h4"], po["adr20"], po["adr_used_pct"], po["zone"] or "",
            po["pivot"], po["r1"], po["s1"],
            po["sigma_pos"] if po["sigma_pos"] is not None else "",
            sg["upper1"] if sg else "", sg["lower1"] if sg else "", sg["upper2"] if sg else "", sg["lower2"] if sg else "",
            po["sigma_used"] if po["sigma_used"] is not None else "",
            cst["pct"] if cst else "", cst["side"] if cst else "", (cst or {}).get("mom") or "", (cst or {}).get("date") or "",
            market.get("vix"), market.get("vix_rank"), market.get("spread") if market.get("spread") is not None else "",
            ev_text, plan_text, " / ".join(p_note + [n for n in notes if not n.startswith("デイトレプラン")]),
            "", "", VERSION,
            d_shape, po["d_rng_atr"] if po["d_rng_atr"] is not None else "", h4_shape, d_struct, h4_struct, pos_prev,
        ])

    # ---- 保有中（エントリー記録）
    positions = []
    if a.positions:
        raw = load_json(a.positions) or []
        if isinstance(raw, dict):   # シートの値そのまま：{"headers": [...], "rows": [[...], ...]}
            hd = raw.get("headers") or []
            raw = [dict(zip(hd, r + [""] * (len(hd) - len(r)))) for r in raw.get("rows", [])]
        prices = {p["symbol"]: p["price"] for p in pairs_out}
        for r in raw:
            sym = str(r.get("銘柄", ""))[:6].upper()
            if r.get("決済日時") or not r.get("口座"):
                continue
            pip = pip_of(sym)
            op = float(r.get("建値") or 0)
            pr = prices.get(sym)
            side = r.get("売買")
            now_pips = None
            if pr and op:
                now_pips = (pr - op) / pip if side == "買い" else (op - pr) / pip
            opened = None
            try:
                opened = dt.datetime.strptime(str(r.get("建てた日時")), "%Y/%m/%d %H:%M").replace(tzinfo=JST)
            except Exception:
                pass
            days = (now - opened).days if opened else None
            hist = str(r.get("NYクローズ含み損益の履歴") or "")
            last_nyc = None
            last_nyc_label = hist.split(" / ")[-1].strip() if hist else ""
            if hist:
                try:
                    last_nyc = float(last_nyc_label.split(" ")[-1])
                except Exception:
                    last_nyc = None
            positions.append({
                "acct": str(r.get("口座")), "ticket": str(r.get("チケット")), "symbol": sym, "side": side,
                "lots": r.get("ロット"), "open": op, "opened": r.get("建てた日時"), "days": days,
                "sl": r.get("最初の損切り") or "", "tp": r.get("最初の利確") or "",
                "target": r.get("分析対象"), "origin": r.get("出どころ"),
                "now_pips": rnd(now_pips), "nyc_count": r.get("NYクローズ回数") or "", "nyc_hist": hist,
                "last_nyc": last_nyc, "last_nyc_label": last_nyc_label,
                "rule40": (last_nyc is not None and last_nyc < -40), "rule20": (last_nyc is not None and last_nyc < -20),
                "long_hold": days is not None and days >= 30,
            })

    hl = []
    for word in ("上", "下"):
        xs = [p["symbol"] for p in pairs_out if p["trend_h1"] == p["trend_h4"] == p["trend_d1"] == word]
        if xs:
            hl.append(f"1時間足・4時間足・日足の向きがそろって{word}：" + "・".join(xs))
    xs = [p["symbol"] for p in pairs_out if p["mtf_swing"] == "本命"]
    if xs:
        hl.append("MTF のスイング区分が「本命」：" + "・".join(f"{p['symbol']}（{p['mtf_align']}）" for p in pairs_out if p["mtf_swing"] == "本命"))
    xs = [f"{p['symbol']}（{p['sigma_pos']:+.2f}σ）" for p in pairs_out if p["sigma_pos"] is not None and abs(p["sigma_pos"]) >= 1]
    if xs:
        hl.append("今週の±1σの外にいる：" + "・".join(xs))
    xs = [f"{p['symbol']}（{p['adr_used_pct']:.0f}%）" for p in pairs_out if (p["adr_used_pct"] or 0) >= 70]
    if xs:
        hl.append("当日の値幅をADRの70%以上使った：" + "・".join(xs))
    xs = [f"{p['symbol']}（{fmt(p['gap'], 1, True)}p）" for p in pairs_out if p["gap"] is not None and abs(p["gap"]) >= 10]
    if xs:
        hl.append("週明けの窓が10pips以上：" + "・".join(xs))
    xs = [f"{p['symbol']}（{p['d_shape']}）" for p in pairs_out if p["d_shape"] and p["d_shape"] not in ("陽線", "陰線", "はらみ足", "値動きなし")]
    if xs:
        hl.append("前日の日足の形が目立つ：" + "・".join(xs))
    hi_ev = [e for e in events if e["impact"] == "High" and not e["passed"]]
    if hi_ev:
        hl.append("この後の重要度 高の指標：" + "・".join(f"{e['time']} {e['ccy']} {e['event']}" for e in hi_ev))
    if (market.get("vix_rank") or 0) >= 70:
        hl.append(f"VIX が過去1年の中で高い位置（{market['vix_rank']}%＝{market.get('vix_window')}営業日のうち{market.get('vix_count_le')}日がこの値以下）")
    rule_hits = [x for x in positions if x["target"] == "○" and x["rule40"]]
    if rule_hits:
        hl.append("NYクローズで含み損40pips超（検討中のルールの対象）：" + "・".join(f"{x['acct']} {x['symbol']} {x['side']}" for x in rule_hits))

    out = {"version": VERSION, "mode": a.mode, "long_hold_note": a.long_hold_note, "highlights": hl, "now": now.isoformat(), "today": today.isoformat(), "dow": DOW[now.weekday()],
           "week": wk, "fresh": fresh, "notes": notes, "market": market, "events": events,
           "daytrade_plan": dplan, "pairs": pairs_out, "positions": positions, "cot_date": cot_date}
    with open(a.out_json, "w", encoding="utf-8") as f:
        json.dump(out, f, ensure_ascii=False, indent=1)
    with open(a.out_rows, "w", encoding="utf-8") as f:
        json.dump({"headers": HEADERS, "rows": rows_out}, f, ensure_ascii=False)
    with open(a.out_md, "w", encoding="utf-8") as f:
        f.write(render_md(out))
    if a.out_push:
        with open(a.out_push, "w", encoding="utf-8") as f:
            f.write(render_push(out))
    print(f"ok: {len(pairs_out)} pairs, {len(events)} events, {len(positions)} positions, notes={len(notes)}")


# ---------------------------------------------------------------- 表の組み立て
def render_md(o):
    L = []
    n = o["now"][:16].replace("T", " ")
    L.append(f"## 朝の分析 {o['today'][5:].replace('-', '/')}（{o['dow']}）{n[11:]}")
    L.append("")
    L.append("**データ**：" + "／".join(("✓" if x["ok"] else "⚠") + f"{x['name']} {x['text']}" for x in o["fresh"]))
    L.append("")
    if o.get("highlights"):
        L.append("### 0. 目立つ点（数字から機械的に拾ったもの）")
        for h in o["highlights"]:
            L.append(f"- {h}")
        L.append("")
    m = o["market"]
    L.append("### 1. 地合い")
    L.append(f"- VIX {fmt(m.get('vix'), 2)}（前日比 {fmt(m.get('vix_chg_pct'), 1, True)}%）・1年の中の順位 {fmt(m.get('vix_rank'), 1)}%（{m.get('vix_rank_date')}）")
    L.append(f"- ドル指数 {fmt(m.get('dxy'), 2)}（{fmt(m.get('dxy_chg_pct'), 2, True)}%）・米10年 {fmt(m.get('us10y'), 3)}%（{fmt(m.get('us10y_chg'), 3, True)}）・S&P500 {fmt(m.get('us500_chg_pct'), 2, True)}%")
    if m.get("us2y") is not None:
        sp_txt = f"{fmt(m.get('spread'), 3)}%pt（{m.get('spread_date')}）" if m.get("spread") is not None else "—"
        L.append(f"- 日米2年：米 {m.get('us2y')}%・日 {m.get('jp2y')}%・差 {sp_txt}・5営業日で {(fmt(m.get('spread_5d_bp'), 1, True) + 'bp') if m.get('spread_5d_bp') is not None else '—'}・判定 {m.get('rates_judgment') or '—'}" + (f"（{m.get('rates_judgment_reason')}）" if m.get('rates_judgment_reason') else ""))
    L.append("")
    L.append("### 2. 今日の重要指標（日本時間・★は重要度 高）")
    if o.get("mode") == "auto":
        hi = [e for e in o["events"] if e["impact"] == "High"]
        L.append(("重要度 高：" + "・".join(f"{e['time']}{'（済）' if e['passed'] else ''} {e['ccy']} {e['event']}" for e in hi)) if hi else "重要度 高：なし")
        L.append(f"（重要度 中も含めた {len(o['events'])}件の一覧・祝日は 7:40 のデイトレ点検を参照）")
    elif o["events"]:
        L.append("| 時刻 | 通貨 | 指標 | 予想 | 前回 |")
        L.append("|---|---|---|---|---|")
        for e in o["events"]:
            L.append(f"| {e['time']}{'（済）' if e['passed'] else ''} | {e['ccy']} | {e['event']}{'★' if e['impact'] == 'High' else ''} | {e['forecast'] or '—'} | {e['previous'] or '—'} |")
    else:
        L.append("なし（重要度 高・中）")
    L.append("")
    L.append("### 3. ペアごと（向きはエントリー記録と同じ物差し：終値・EMA20・EMA50）")
    L.append("| ペア | 現在値 | 前日比 | 向き 1H/4H/日 | MTF（月週日） | スイング | ATR 1H | ADR消化 | ピボット |")
    L.append("|---|---|---|---|---|---|---|---|---|")
    for p in o["pairs"]:
        pr = f"{p['price']:.{p['price_digits']}f}" if p["price"] is not None else "—"
        gap = f"（窓 {fmt(p['gap'], 1, True)}）" if p["gap"] is not None and abs(p["gap"]) >= 1 else ""
        L.append(f"| {p['symbol']} | {pr} | {fmt(p['from_prev'], 1, True)}{gap} | {p['trend_h1'] or '—'}/{p['trend_h4'] or '—'}/{p['trend_d1'] or '—'} | "
                 f"{p['mtf_m'] or '—'}{p['mtf_w'] or '—'}{p['mtf_d'] or '—'} {p['mtf_align'] or ''} | {p['mtf_swing'] or '—'} | {fmt(p['atr_h1'])} | {fmt(p['adr_used_pct'], 0)}% | {p['zone'] or '—'} |")
    L.append("")
    L.append("### 3b. ローソク足（直近の確定足の形と、高値・安値の並び）")
    if o["pairs"] and o["pairs"][0].get("d_date"):
        p0 = o["pairs"][0]
        L.append(f"日足は {p0['d_date']}（NYクローズ区切り）、4時間足は {p0.get('h4_jst') or '—'} 開始の足（日本時間）が直近の確定足")
    L.append("| ペア | 日足の形 | 日足の値幅÷ATR | 4時間足の形 | 日足の並び | 4時間足の並び | 今日（前日高安と比べて） |")
    L.append("|---|---|---|---|---|---|---|")
    for p in o["pairs"]:
        dg = p["price_digits"]
        def sw(lab, hi, lo):
            if not lab:
                return "—"
            return lab + (f"・山 {hi:.{dg}f}／谷 {lo:.{dg}f}" if hi is not None and lo is not None else "")
        L.append(f"| {p['symbol']} | {p['d_shape'] or '—'} | {fmt(p['d_rng_atr'], 2)} | {p['h4_shape'] or '—'} | "
                 f"{sw(p['d_struct'], p['d_swing_high'], p['d_swing_low'])} | {sw(p['h4_struct'], p['h4_swing_high'], p['h4_swing_low'])} | {p['pos_prev'] or '—'} |")
    L.append("")
    L.append("形の決め方：包み足＝前の足と色が逆で実体が前の実体を包む（前が十字線のときは除く）／はらみ足＝前の足の高安の内側／十字線＝実体が値幅の10%以下／長いヒゲ＝ヒゲが値幅の50%以上かつ実体の2倍以上／大陽線・大陰線＝実体が値幅の70%以上かつ値幅がATRの1.2倍以上。並び＝前後2本より高い山・安い谷の、直近2つずつを比べる（高↑＝高値切り上げ、安↓＝安値切り下げ）。山・谷は確定したものだけなので、直近の値動きが並びに入るまで2本ほど遅れる")
    L.append("")
    L.append(f"### 4. 今週の週σ（{o['week']} の週）")
    L.append("| ペア | −2σ | −1σ | +1σ | +2σ | 今の位置 | +1σまで | −1σまで | 週の値幅÷±1σ幅 |")
    L.append("|---|---|---|---|---|---|---|---|---|")
    for p in o["pairs"]:
        s = p["sigma"]
        if not s:
            L.append(f"| {p['symbol']} | — | — | — | — | — | — | — | — |")
            continue
        d = p["price_digits"]
        L.append(f"| {p['symbol']} | {s['lower2']:.{d}f} | {s['lower1']:.{d}f} | {s['upper1']:.{d}f} | {s['upper2']:.{d}f} | "
                 f"{fmt(p['sigma_pos'], 2, True)}σ | {fmt(p['to_u1'])}p | {fmt(p['to_l1'])}p | {fmt(p['sigma_used'], 0)}% |")
    L.append("")
    L.append("過去の当たり方（2025-10〜・10ペア60週）：週の終値が±1σの内側 70.5%／週のうちに1σへ届く 54.0%／届いた後に週末までに内側へ戻る 46.3%／同じ週に2σまで伸びる 19.9%")
    L.append("")
    L.append(f"### 5. COT（{o['cot_date']} 締め。背景だけ：翌週の方向の予測力は確認できなかった）")
    L.append("| ペア | 投機筋の向き | 偏り（全期間の中の位置） | 4週の勢い | 週次判定 |")
    L.append("|---|---|---|---|---|")
    for p in o["pairs"]:
        c = p["cot"]
        if c:
            # 見出しの締め日（USDJPY）と違うペアは、その行に締め日を書く（EURJPY は欠測が多く古い週が残る）
            own = f"（{c['date']} 締め）" if c.get("date") and c["date"] != o["cot_date"] else ""
            L.append(f"| {p['symbol']}{own} | {c['side']} | {fmt(c['pct'], 1)} | {c['mom'] or '—'} | {c['week'] or '—'} |")
    L.append("")
    L.append("### 6. 保有中（エントリー記録から・現在値は目安）")
    ps = o["positions"]
    mine = [x for x in ps if x["target"] == "○" and not x["long_hold"]]
    longs = [x for x in ps if x["target"] == "○" and x["long_hold"]]
    others = [x for x in ps if x["target"] != "○"]
    if not ps:
        L.append("なし（またはエントリー記録を読んでいない）")
    if mine:
        L.append("| 口座 | ペア | 売買 | ロット | 建値 | 今 | 直近のNYクローズ時点 | 検討中のNYクローズのルール |")
        L.append("|---|---|---|---|---|---|---|---|")
        for x in mine:
            rule = "当てはまる（含み損40pips超）" if x["rule40"] else ("20pips超・40pips以下" if x["rule20"] else "当てはまらない")
            if x["last_nyc"] is None:
                rule = "まだNYクローズをまたいでいない"
            L.append(f"| {x['acct']} | {x['symbol']} | {x['side']} | {x['lots']} | {x['open']} | {fmt(x['now_pips'], 1, True)}p | {(x['last_nyc_label'] + 'p') if x['last_nyc'] is not None else '—'} | {rule} |")
    if longs:
        tot = {}
        for x in longs:
            tot.setdefault(x["acct"], []).append(f"{x['symbol']} {x['side']} {x['lots']}（{x['opened'][:10]}・{fmt(x['now_pips'], 0, True)}p）")
        for k, v in tot.items():
            L.append(f"- 長期保有（30日以上）{k}：" + "、".join(v) + (f"（{o['long_hold_note']}）" if o.get("long_hold_note") else ""))
    if others:
        grp = {}
        for x in others:
            grp.setdefault(f"{x['acct']}・{x['origin']}", []).append(f"{x['symbol']} {x['side']}")
        L.append(f"- 分析の対象外 {len(others)}本：" + "／".join(f"{k}：{'、'.join(v)}" for k, v in grp.items()))
    L.append("")
    dp = o["daytrade_plan"]
    L.append(f"### 7. デイトレプラン（{dp.get('plan_date')}・{dp.get('run')}・{'発注可' if dp.get('order_ok') else '発注不可'}）")
    if o.get("mode") == "auto":
        if dp["rows"]:
            L.append("候補 " + str(len(dp["rows"])) + "件：" + " / ".join(f"{r['symbol']} {r['side']} 型{r['setup']}（{r['state']}）" for r in dp["rows"]) + "（価格・検算は 7:40 のデイトレ点検を参照）")
        else:
            L.append("今日の候補はなし（条件未達の案の表は 7:40 のデイトレ点検を参照）")
    elif dp["rows"]:
        L.append("| 型 | ペア | 売買 | Entry帯 | SL A／B | TP A／B | RR A／B | 期限 | 状態 |")
        L.append("|---|---|---|---|---|---|---|---|---|")
        for r in dp["rows"]:
            L.append(f"| {r['setup']} | {r['symbol']} | {r['side']} | {r['entry']} | {r['sl_a'] or '—'}／{r['sl_b'] or '—'} | {r['tp_a'] or '—'}／{r['tp_b'] or '—'} | {r['rr_a'] or '—'}／{r['rr_b'] or '—'} | {r['expires']} | {r['state']} |")
    else:
        rj = dp.get("rejections") or {}
        rj_text = "・".join(f"{k}{v}" for k, v in rj.items() if v)
        L.append(f"今日の候補はなし" + (f"（落ちた理由：{rj_text}）" if rj_text else ""))
    for b in dp.get("banners") or []:
        L.append(f"- {b}")
    L.append("")
    if o["notes"]:
        L.append("**データの注意**：" + "／".join(o["notes"]))
    return "\n".join(L) + "\n"


def render_push(o):
    """通知用の要点（3〜5行）。1行目は要約"""
    warn = [x["name"] for x in o["fresh"] if not x["ok"]]
    ps = [x for x in o["positions"] if x["target"] == "○" and not x["long_hold"]]
    hits = [x for x in ps if x["rule40"]]
    head = f"朝の分析 {o['today'][5:].replace('-', '/')}（{o['dow']}）：" + (f"⚠古いデータ {'・'.join(warn)}" if warn else "データ異常なし")
    head += f"／保有中（本人の判断・30日未満）{len(ps)}本" + (f"・NYクローズで含み損40pips超 " + "、".join(f"{x['symbol']} {x['side']}" for x in hits) if hits else "")
    lines = [head]
    for h in o["highlights"]:
        if h.startswith("NYクローズで含み損40pips超"):
            continue   # 1行目に入れた
        lines.append("・" + h)
        if len(lines) >= 4:
            break
    lines.append("表は本文に。見立て（買い目線・売り目線・様子見）を返信すれば記録します")
    return "\n".join(lines[:5]) + "\n"


if __name__ == "__main__":
    main()
