#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""朝の分析：前日の答え合わせ v1.01（Python 3・標準ライブラリだけ）

前の営業日の朝の記録（「朝の分析」タブの9行）が、その日の NYクローズまでにどうなったかを出す。
  - 相場：朝の価格から NYクローズの終値まで、朝の後の高値・安値、前日高安、R1・S1、週σ
  - 本人の取引：朝の記録の後に建てた取引が、朝の日足の向きと同じ向きか逆か
事実だけを出す。売買の判断や勧めはしない。口座番号・ロット・円の金額は出さない。
v1.01：out.json の summary.pl_sign に、窓の中の取引の「合計損益」を足した向き（プラス／マイナス／ゼロ）だけを出す（金額は出さない）。
定義は ops/MORNING_REVIEW.md。morning_brief.py は使わない（触らない）。

使い方：
  python3 review.py --sheet sheet.json --data /tmp/morning/data --trades trades.json \
    [--positions positions.json] [--exclude-comment 文字列 ...] \
    --out-rows review_rows.json --out-md review.md --out-push review_push.txt --out-json review.json
    --sheet     「朝の分析」タブの見出しと直近の行（{"headers","rows"} または Sheets の {"values"}。表示値のまま）
    --data      fetch.sh の保存先（h1-bars.json・ny-daily-<ペア>.csv を使う）
    --trades    「取引一覧」タブの見出しと末尾の行（表示値のまま）
    --positions 「エントリー記録」の保有中の行（morning_brief.py と同じ形）
    --date      対象日 YYYY-MM-DD（試験用。省略時は決め方どおり）
    --now       今の時刻（ISO、または "YYYY-MM-DD HH:MM" の日本時間。試験用）
"""
import argparse
import collections
import csv
import datetime as dt
import json
import os
import re
import sys
from zoneinfo import ZoneInfo

VERSION = "1.01"
JST = dt.timezone(dt.timedelta(hours=9))
NY = ZoneInfo("America/New_York")
DOW = "月火水木金土日"
PAIRS = ["USDJPY", "EURUSD", "GBPUSD", "AUDUSD", "NZDUSD", "USDCAD", "USDCHF", "EURGBP", "EURJPY"]
MINUS = "−"

# 「答え合わせ」タブの列（この順番と文字を変えない）
HEADERS = [
    "対象日", "朝の記録日時", "曜日", "ペア", "朝の現在値",
    "朝の向き 1時間足", "朝の向き 4時間足", "朝の向き 日足", "朝の向きのそろい", "朝のMTF スイング区分",
    "NYクローズ（日本時間）", "NYクローズの終値", "朝→NYクローズ（pips）", "日足の向きどおりか",
    "朝の後の高値まで（pips）", "朝の後の安値まで（pips）", "その日の高値", "その日の安値",
    "前日高安との位置（NYクローズ時点）", "値幅÷ADR20（%）", "朝の後にR1に届いたか", "朝の後にS1に届いたか",
    "週σの位置（朝）", "週σの位置（NYクローズ）", "本人の見立て", "見立てどおりか",
    "本人の取引 同じ向き（本数）", "本人の取引 同じ向き（pips）", "本人の取引 逆向き（本数）", "本人の取引 逆向き（pips）",
    "本人の取引 日足が横（本数）", "本人の取引 日足が横（pips）", "未決済（本数）", "朝の記録より前に建てた取引（本数）",
    "取引の明細", "作成日時", "版",
]
assert len(HEADERS) == 37

# 「朝の分析」タブの見出し（読むものだけ）
M_DATE, M_REC, M_PAIR, M_PRICE = "日付", "記録日時", "ペア", "現在値"
M_D1, M_D4, M_DD = "向き 1時間足", "向き 4時間足", "向き 日足"
M_SWING, M_ADR, M_R1, M_S1 = "MTF スイング区分", "ADR20 pips", "R1", "S1"
M_SPOS, M_U1, M_L1, M_VIEW = "週σの中の位置（σ）", "週の上限1σ", "週の下限1σ", "本人の見立て"


# ---------------------------------------------------------------- 小道具
def cell(v):
    if v is None:
        return ""
    if isinstance(v, float):
        s = repr(v)
        return s[:-2] if s.endswith(".0") else s
    return str(v)


def num(v):
    """シートの表示値を数にする（"1,234"・"−5.1"・"+3" も読む）。読めなければ None"""
    if v is None or isinstance(v, bool):
        return None
    if isinstance(v, (int, float)):
        return float(v)
    s = str(v).strip().replace(",", "").replace(MINUS, "-").replace("＋", "+").replace("－", "-")
    if not s:
        return None
    try:
        return float(s)
    except ValueError:
        return None


def load_table(path):
    """{"headers","rows"}・{"values"}・[[見出し],[行],...] のどれでも読む。行は見出しの長さにそろえる"""
    if not path or not os.path.exists(path):
        return [], []
    try:
        with open(path, encoding="utf-8") as f:
            raw = json.load(f)
    except (OSError, ValueError):
        return [], []
    if isinstance(raw, dict) and "values" in raw:
        vals = raw.get("values") or []
        headers, rows = (vals[0], vals[1:]) if vals else ([], [])
    elif isinstance(raw, dict):
        headers, rows = raw.get("headers") or [], raw.get("rows") or []
    elif isinstance(raw, list) and raw and isinstance(raw[0], dict):   # 見出し→値 の配列
        headers = list(raw[0].keys())
        rows = [[r.get(h, "") for h in headers] for r in raw if isinstance(r, dict)]
    elif isinstance(raw, list):
        headers, rows = (raw[0], raw[1:]) if raw else ([], [])
    else:
        return [], []
    headers = [cell(h).strip() for h in (headers or [])]
    out = []
    for r in rows or []:
        if not isinstance(r, list):
            continue
        r = [cell(x) for x in r][:len(headers)]
        r += [""] * (len(headers) - len(r))
        if any(x.strip() for x in r):
            out.append(dict(zip(headers, r)))
    return headers, out


def find_col(headers, *names):
    """見出しの名前で列を探す。完全一致を先に、なければ前方一致（「（サーバー）」の列は除く）"""
    for n in names:
        if n in headers:
            return n
    for n in names:
        for h in headers:
            if h.startswith(n) and "サーバー" not in h:
                return h
    return None


def parse_dt(s):
    """"2026/12/01 14:43"・"2026-12-01 09:54 JST"・"2026/12/2 2:17:05" などを日本時間の時刻にする"""
    m = re.match(r"\s*(\d{4})[-/](\d{1,2})[-/](\d{1,2})[ T]+(\d{1,2}):(\d{2})(?::(\d{2}))?", str(s or ""))
    if not m:
        return None
    y, mo, d, h, mi, se = (int(x) if x else 0 for x in m.groups())
    try:
        return dt.datetime(y, mo, d, h, mi, se, tzinfo=JST)
    except ValueError:
        return None


def parse_date(s):
    m = re.match(r"\s*(\d{4})[-/](\d{1,2})[-/](\d{1,2})", str(s or ""))
    if not m:
        return None
    try:
        return dt.date(int(m.group(1)), int(m.group(2)), int(m.group(3)))
    except ValueError:
        return None


def parse_now(s):
    if not s:
        return dt.datetime.now(JST)
    try:
        t = dt.datetime.fromisoformat(s.replace("Z", "+00:00"))
    except ValueError:
        t = dt.datetime.strptime(s, "%Y-%m-%d %H:%M")
    return (t if t.tzinfo else t.replace(tzinfo=JST)).astimezone(JST)


def pip_of(sym):
    return 0.01 if sym.endswith("JPY") else 0.0001


def digits(sym):
    return 3 if sym.endswith("JPY") else 5


def r1(x):
    return None if x is None else round(x + 0.0, 1)


def signed(x, nd=1):
    """表示用：+12.3 / −4.5（マイナスは全角の − ）"""
    if x is None:
        return "—"
    s = f"{abs(x):.{nd}f}"
    return ("+" if x > 0 else MINUS if x < 0 else "±") + s


def md_label(d):
    return f"{d.month}/{d.day}（{DOW[d.weekday()]}）"


def ny_close_jst(d):
    """NY 17:00（その日）を日本時間にする。冬は翌日 7:00、夏は翌日 6:00"""
    return dt.datetime(d.year, d.month, d.day, 17, 0, tzinfo=NY).astimezone(JST)


def prev_weekday(d):
    d -= dt.timedelta(days=1)
    while d.weekday() >= 5:
        d -= dt.timedelta(days=1)
    return d


def sym_of(s):
    s = re.sub(r"[^A-Za-z]", "", str(s or "")).upper()
    return s[:6]


def side_of(s):
    s = str(s or "").strip().lower()
    if s in ("買い", "買", "buy", "long", "ロング"):
        return "買い"
    if s in ("売り", "売", "sell", "short", "ショート"):
        return "売り"
    return ""


def dir_of(s):
    s = str(s or "").strip()
    if s in ("上", "↑", "Up", "up"):
        return "上"
    if s in ("下", "↓", "Down", "down"):
        return "下"
    if s in ("横", "→", "Flat", "flat"):
        return "横"
    return ""


# ---------------------------------------------------------------- データ
def load_h1(data_dir):
    try:
        with open(os.path.join(data_dir, "h1-bars.json"), encoding="utf-8") as f:
            raw = json.load(f)
    except (OSError, ValueError):
        return {}
    pairs = raw.get("pairs") if isinstance(raw, dict) else None
    out = {}
    for sym, bars in (pairs.items() if isinstance(pairs, dict) else []):
        lst = []
        for b in bars if isinstance(bars, list) else []:
            if not isinstance(b, dict):
                continue
            t = parse_dt(b.get("time_jst"))
            h, l, c = num(b.get("h")), num(b.get("l")), num(b.get("c"))
            if t and h is not None and l is not None and c is not None:
                lst.append((t, h, l, c))
        lst.sort()
        out[sym] = lst
    return out


def load_daily(data_dir, sym):
    path = os.path.join(data_dir, f"ny-daily-{sym}.csv")
    rows = []
    try:
        with open(path, encoding="utf-8", newline="") as f:
            for r in csv.DictReader(f):
                d = parse_date(r.get("date_ny"))
                h, l, c = num(r.get("high")), num(r.get("low")), num(r.get("close"))
                if d and h is not None and l is not None and c is not None:
                    rows.append((d, h, l, c))
    except OSError:
        return None
    rows.sort()
    return rows


# ---------------------------------------------------------------- 対象日
def pick_target(morning, now, forced=None):
    """(対象日, その日の9行, 記録日時, 注) を返す。見つからなければ (None, ...)"""
    by_date = collections.defaultdict(lambda: collections.defaultdict(list))
    for r in morning:
        d = parse_date(r.get(M_DATE))
        if d:
            by_date[d][r.get(M_REC, "").strip()].append(r)
    if forced:
        dates = [forced]
    else:
        dates = sorted((d for d in by_date if d.weekday() < 5 and d < now.date()), reverse=True)
    for d in dates:
        groups = by_date.get(d) or {}
        if not groups:
            continue
        rec = max(groups, key=lambda k: (parse_dt(k) or dt.datetime.min.replace(tzinfo=JST), k))
        rows = groups[rec]
        got = {r.get(M_PAIR, "").strip(): r for r in rows}
        if all(p in got for p in PAIRS) and len(rows) == len(PAIRS):
            note = ""
            if len(groups) > 1:
                note = f"{md_label(d)}の朝の記録が{len(groups)}組あるため、記録日時がいちばん新しい組（{rec}）を使った"
            return d, [got[p] for p in PAIRS], rec, note
        if forced:
            return None, [], "", f"{md_label(d)}の朝の記録（{rec}）が9ペアそろっていない"
    return None, [], "", ""


# ---------------------------------------------------------------- 相場の列
def market_cols(sym, mrow, rec_t, d, nyc, h1, daily, notes):
    """相場の列（E〜X のうち相場のもの）を dict で返す。足りないものは None"""
    pip, nd = pip_of(sym), digits(sym)
    e = num(mrow.get(M_PRICE))
    out = {"E": e}
    # NYクローズの終値・その日の高値安値・前日
    q = r = l_ = None
    ph = pl = None
    rows = daily if daily is not None else []
    hit = next((x for x in rows if x[0] == d), None)
    prev = [x for x in rows if x[0] < d]
    if hit:
        q, r, l_ = hit[1], hit[2], hit[3]
    else:
        start = ny_close_jst(d - dt.timedelta(days=1))
        bars = [b for b in h1.get(sym, []) if start <= b[0] < nyc]
        have_first = any(b[0] == start for b in bars)
        have_last = any(b[0] == nyc - dt.timedelta(hours=1) for b in bars)
        if bars and have_first and have_last:
            q, r, l_ = max(b[1] for b in bars), min(b[2] for b in bars), bars[-1][3]
            notes.add("日足のファイルに対象日の行が無いため1時間足から作成")
        else:
            notes.add("日足のファイルに対象日の行が無く、1時間足もそろっていないため、終値・高値・安値は空欄")
    if prev:
        ph, pl = prev[-1][1], prev[-1][2]
    L = round(l_, nd) if l_ is not None else None
    Q = round(q, nd) if q is not None else None
    R = round(r, nd) if r is not None else None
    out.update(L=L, Q=Q, R=R)
    out["M"] = r1((L - e) / pip) if (L is not None and e is not None) else None
    # 朝の後の足：朝の記録時刻を含む足の次の足 〜 NYクローズの1時間前に始まる足
    first = rec_t.replace(minute=0, second=0, microsecond=0) + dt.timedelta(hours=1)
    last = nyc - dt.timedelta(hours=1)
    after = [b for b in h1.get(sym, []) if first <= b[0] <= last]
    if after and after[0][0] == first and after[-1][0] == last:
        hi, lo = max(b[1] for b in after), min(b[2] for b in after)
    else:
        hi = lo = None
        notes.add("朝の後の1時間足がそろっていないペアは、朝の後の高値・安値・R1・S1 を空欄")
    out["O"] = r1((hi - e) / pip) if (hi is not None and e is not None) else None
    out["P"] = r1((e - lo) / pip) if (lo is not None and e is not None) else None
    # 前日高安との位置
    if Q is not None and R is not None and ph is not None and pl is not None:
        up, dn = Q > round(ph, nd), R < round(pl, nd)
        out["S"] = "両方" if (up and dn) else "高値を上抜け" if up else "安値を下抜け" if dn else "前日の範囲内"
    else:
        out["S"] = None
    adr = num(mrow.get(M_ADR))
    out["ADR"] = adr
    out["T"] = int(round((Q - R) / pip / adr * 100)) if (Q is not None and R is not None and adr) else None
    r1v, s1v = num(mrow.get(M_R1)), num(mrow.get(M_S1))
    out["U"] = ("はい" if hi >= r1v else "いいえ") if (hi is not None and r1v is not None) else None
    out["V"] = ("はい" if lo <= s1v else "いいえ") if (lo is not None and s1v is not None) else None
    u1, l1 = num(mrow.get(M_U1)), num(mrow.get(M_L1))
    if L is not None and u1 is not None and l1 is not None and u1 > l1:
        c, s = (u1 + l1) / 2, (u1 - l1) / 2
        out["X"] = round((L - c) / s + 0.0, 2)
    else:
        out["X"] = None
    return out


def judge(dirv, m, adr):
    """日足の向きどおりか（N）"""
    if dirv == "横":
        return "—"
    if dirv not in ("上", "下") or m is None or not adr:
        return None
    if abs(m) < adr * 0.1:
        return "ほぼ横ばい"
    return "○" if (dirv == "上") == (m > 0) else "×"


def judge_view(view, m, adr):
    """見立てどおりか（Z）"""
    v = str(view or "").strip()
    if v not in ("買い目線", "売り目線") or m is None or not adr:
        return None
    if abs(m) < adr * 0.1:
        return "ほぼ横ばい"
    return "○" if (v == "買い目線") == (m > 0) else "×"


# ---------------------------------------------------------------- 取引
class Trade:
    __slots__ = ("acct", "pos", "sym", "side", "opened", "closed", "lots", "pips", "sltp", "reason", "kind",
                 "open_flag", "dual")

    def __init__(self, **k):
        for s in self.__slots__:
            setattr(self, s, k.get(s))


def read_trades(path, excludes):
    """取引一覧を読み、除外・分割決済のまとめ・2口座の重なりを片づけた取引の一覧を返す。
    返り値：(取引, 読み込んだ最初の決済日時, 読めたか, 注, 損益の行)
    損益の行は [(建てた時刻, 合計損益 or None), ...]。除外と9ペアの絞り込みだけをして、分割決済も2口座もそのまま（v1.01）"""
    headers, rows = load_table(path)
    if not headers:
        return [], None, False, "取引一覧が読めない", []
    c = {k: find_col(headers, *names) for k, names in {
        "acct": ("口座",), "pos": ("ポジション番号",), "ticket": ("チケット",),
        "open": ("建て日時（日本時間）", "建て日時"), "close": ("決済日時（日本時間）", "決済日時"),
        "sym": ("銘柄",), "side": ("売買",), "lots": ("ロット",), "sl": ("損切り",), "tp": ("利確",),
        "pips": ("pips",), "reason": ("決済理由",), "kind": ("種類",), "comment": ("MT4のコメント", "コメント"),
        "pl": ("合計損益",),
    }.items()}
    for need in ("acct", "open", "sym", "side", "pips"):
        if not c[need]:
            return [], None, False, f"取引一覧の見出しに「{ {'acct': '口座', 'open': '建て日時（日本時間）', 'sym': '銘柄', 'side': '売買', 'pips': 'pips'}[need] }」が無い", []
    g = lambda r, k: r.get(c[k], "") if c[k] else ""
    closes = [t for t in (parse_dt(g(r, "close")) for r in rows) if t]
    first_close = min(closes) if closes else None
    groups = collections.OrderedDict()
    pl_rows = []
    for r in rows:
        if any(x and x in g(r, "comment") for x in excludes):
            continue
        sym, side, t = sym_of(g(r, "sym")), side_of(g(r, "side")), parse_dt(g(r, "open"))
        if sym not in PAIRS or not side or not t:
            continue
        pl_rows.append((t, num(g(r, "pl")) if c["pl"] else None))
        key_pos = g(r, "pos").strip() or g(r, "ticket").strip() or f"row{len(groups)}"
        groups.setdefault((g(r, "acct").strip(), key_pos), []).append(r)
    trades = []
    for (acct, pos), rs in groups.items():
        lots = [num(g(r, "lots")) for r in rs]
        pips = [num(g(r, "pips")) for r in rs]
        pairs_lp = [(lt, p) for lt, p in zip(lots, pips) if p is not None]
        if not pairs_lp:
            continue
        if all(lt and lt > 0 for lt, _ in pairs_lp):
            pv = sum(lt * p for lt, p in pairs_lp) / sum(lt for lt, _ in pairs_lp)   # ロットで重みを付けた平均
        else:
            pv = sum(p for _, p in pairs_lp) / len(pairs_lp)
        closed = [parse_dt(g(r, "close")) for r in rs]
        last = max(range(len(rs)), key=lambda i: closed[i] or dt.datetime.min.replace(tzinfo=JST))
        sltp = any((num(g(r, "sl")) or 0) != 0 or (num(g(r, "tp")) or 0) != 0 for r in rs)
        trades.append(Trade(acct=acct, pos=pos, sym=sym_of(g(rs[0], "sym")), side=side_of(g(rs[0], "side")),
                            opened=min(parse_dt(g(r, "open")) for r in rs), closed=closed[last],
                            lots=sum(lt or 0 for lt in lots), pips=pv, sltp=sltp,
                            reason=g(rs[last], "reason").strip(), kind=g(rs[0], "kind").strip(),
                            open_flag=False, dual=False))
    return dedupe(trades), first_close, True, "", pl_rows


def read_positions(path, excludes):
    headers, rows = load_table(path)
    if not headers:
        return [], False
    c = {k: find_col(headers, *names) for k, names in {
        "acct": ("口座",), "ticket": ("チケット",), "sym": ("銘柄",), "side": ("売買",), "open": ("建てた日時",),
        "closed": ("決済日時",), "target": ("分析対象",), "comment": ("MT4のコメント",), "sl": ("最初の損切り",),
        "tp": ("最初の利確",), "kind": ("種類",),
    }.items()}
    g = lambda r, k: r.get(c[k], "") if c[k] else ""
    out = []
    for r in rows:
        if not g(r, "acct").strip() or g(r, "closed").strip():
            continue
        if g(r, "target").strip() == "×" or any(x and x in g(r, "comment") for x in excludes):
            continue
        sym, side, t = sym_of(g(r, "sym")), side_of(g(r, "side")), parse_dt(g(r, "open"))
        if sym not in PAIRS or not side or not t:
            continue
        out.append(Trade(acct=g(r, "acct").strip(), pos=g(r, "ticket").strip(), sym=sym, side=side, opened=t,
                         closed=None, lots=None, pips=None,
                         sltp=(num(g(r, "sl")) or 0) != 0 or (num(g(r, "tp")) or 0) != 0,
                         reason="", kind=g(r, "kind").strip(), open_flag=True, dual=False))
    return dedupe(out), True


def dedupe(trades):
    """2口座に同じ取引（銘柄・売買が同じ、建てた時刻の差が120秒以内、口座が違う）→ 1本。
    残すのは損切りか利確が入っている方（同じなら建てた時刻が早い方）"""
    trades = sorted(trades, key=lambda t: (t.opened, t.acct))
    used = set()
    out = []
    for i, a in enumerate(trades):
        if i in used:
            continue
        mate = None
        for j in range(i + 1, len(trades)):
            b = trades[j]
            if (b.opened - a.opened).total_seconds() > 120:
                break
            if j not in used and b.acct != a.acct and b.sym == a.sym and b.side == a.side:
                mate = j
                break
        if mate is None:
            out.append(a)
            continue
        used.add(mate)
        b = trades[mate]
        keep = b if (b.sltp and not a.sltp) else a
        keep.dual = True
        out.append(keep)
    return out


def kind_short(k):
    if "スイング" in k:
        return "スイング"
    if "デイ" in k:
        return "デイ"
    return k


# ---------------------------------------------------------------- 本体
def main():
    ap = argparse.ArgumentParser(description="朝の分析：前日の答え合わせ")
    ap.add_argument("--sheet", required=True)
    ap.add_argument("--data", required=True)
    ap.add_argument("--trades")
    ap.add_argument("--positions")
    ap.add_argument("--exclude-comment", action="append", default=[])
    ap.add_argument("--date")
    ap.add_argument("--now")
    ap.add_argument("--out-rows", required=True)
    ap.add_argument("--out-md")
    ap.add_argument("--out-push")
    ap.add_argument("--out-json")
    a = ap.parse_args()

    now = parse_now(a.now)
    excludes = [x for x in a.exclude_comment if x]
    _, morning = load_table(a.sheet)
    forced = parse_date(a.date) if a.date else None
    target, mrows, rec, pick_note = pick_target(morning, now, forced)
    notes = collections.OrderedDict()   # 順番を保つ集合
    notes_add = lambda s: notes.setdefault(s, None)

    class N:   # notes.add の代わり
        add = staticmethod(notes_add)

    result = {"version": VERSION, "generated_at": now.strftime("%Y-%m-%d %H:%M") + " JST", "status": "", "target_date": "",
              "record_time": rec, "nyc_jst": "", "rows": [], "summary": {}, "notes": [], "push": ""}
    rows_out = []
    if not target:
        result["status"] = "no_target"
        push = "前日の答え合わせ：対象の朝の記録なし" + (f"（{pick_note}）" if pick_note else "")
        md_txt = f"### 前日の答え合わせ\n{push}\n"
        return finish(a, result, rows_out, push, md_txt)

    nyc = ny_close_jst(target)
    result.update(target_date=target.isoformat(), nyc_jst=nyc.strftime("%Y-%m-%d %H:%M"))
    label = md_label(target)
    if now < nyc:
        result["status"] = "before_close"
        push = f"前日 {target.month}/{target.day}（{DOW[target.weekday()]}）の答え合わせ：NYクローズ前のため未作成"
        md_txt = f"### 前日の答え合わせ {label}\n{push}（NYクローズ {nyc.strftime('%m/%d %H:%M')}）\n"
        return finish(a, result, rows_out, push, md_txt)
    if pick_note:
        notes_add(pick_note)
    expect_prev = prev_weekday(now.date())
    if not forced and target != expect_prev:
        notes_add(f"直前の平日 {md_label(expect_prev)}の朝の記録が無い（またはそろっていない）ため、{label}を対象にした")

    rec_t = parse_dt(rec) or parse_dt(f"{target.isoformat()} 09:00")
    prev_nyc = ny_close_jst(target - dt.timedelta(days=1))
    h1 = load_h1(a.data)
    if not h1:
        notes_add("h1-bars.json が読めない")

    # ---- 取引
    trades_ok, trades, pos_list, pos_ok, pl_rows = False, [], [], False, []
    if a.trades:
        trades, first_close, trades_ok, why, pl_rows = read_trades(a.trades, excludes)
        if trades_ok and (first_close is None or first_close >= prev_nyc):
            trades_ok, trades = False, []
            notes_add("取引一覧の読み込み範囲が足りない（読み込んだ最初の決済が、前日の NYクローズより後）ため、取引の列は空欄")
        elif not trades_ok:
            notes_add(f"{why}ため、取引の列は空欄")
    else:
        notes_add("取引一覧を渡していないため、取引の列は空欄")
    if a.positions:
        pos_list, pos_ok = read_positions(a.positions, excludes)
        if not pos_ok:
            notes_add("保有中（エントリー記録）が読めないため、未決済は空欄")

    in_win = lambda t: rec_t <= t.opened < nyc
    pre_win = lambda t: prev_nyc <= t.opened < rec_t

    created = now.strftime("%Y-%m-%d %H:%M") + " JST"
    tot = collections.Counter()
    tot_p = collections.defaultdict(float)
    marks = collections.Counter()
    details_all = []
    for sym, mrow in zip(PAIRS, mrows):
        daily = load_daily(a.data, sym)
        if daily is None:
            notes_add("日足のファイル（ny-daily）が読めないペアがある")
        mk = market_cols(sym, mrow, rec_t, target, nyc, h1, daily, N)
        d1, d4, dd = (mrow.get(k, "").strip() for k in (M_D1, M_D4, M_DD))
        dirs = [dir_of(x) for x in (d1, d4, dd)]
        sorou = "上（3つ）" if dirs == ["上"] * 3 else "下（3つ）" if dirs == ["下"] * 3 else "そろわず"
        dday = dirs[2]
        n = judge(dday, mk["M"], mk["ADR"])
        z = judge_view(mrow.get(M_VIEW), mk["M"], mk["ADR"])
        if n:
            marks[n] += 1
        # 取引
        cnt = collections.Counter()
        pp = collections.defaultdict(float)
        det = []
        rel = lambda t: "横" if dday not in ("上", "下") else ("同" if (t.side == "買い") == (dday == "上") else "逆")
        if trades_ok:
            for t in trades:
                if t.sym != sym:
                    continue
                if in_win(t):
                    k = {"同": "same", "逆": "opp", "横": "flat"}[rel(t)]
                    cnt[k] += 1
                    pp[k] += t.pips
                    det.append((t.opened, t, ""))
                elif pre_win(t):
                    cnt["pre"] += 1
                    det.append((t.opened, t, "（朝より前）"))
        if pos_ok:
            for t in pos_list:
                if t.sym != sym:
                    continue
                if in_win(t):
                    cnt["open"] += 1
                    det.append((t.opened, t, "未決済"))
                elif pre_win(t):
                    cnt["pre"] += 1
                    det.append((t.opened, t, "未決済（朝より前）"))
        det.sort(key=lambda x: x[0])
        txt = []
        for when, t, tag in det:
            hm = when.strftime("%H:%M") if when.date() == target else f"{when.month}/{when.day} {when.strftime('%H:%M')}"
            body = " ".join(x for x in (hm, t.side, kind_short(t.kind), rel(t)) if x) + " "
            if t.open_flag:
                body += tag
            else:
                body += signed(t.pips)
                if "損切り" in t.reason:
                    body += "（損切り）"
                elif "利確" in t.reason:
                    body += "（利確）"
                body += tag
            if t.dual:
                body += "（2口座）"
            txt.append(body)
            details_all.append((when, sym, body))
        for k in ("same", "opp", "flat"):
            tot[k] += cnt[k]
            tot_p[k] += pp[k]
        tot["open"] += cnt["open"]
        tot["pre"] += cnt["pre"]
        tr = lambda k: (cnt[k] if trades_ok else "")
        tp = lambda k: (r1(pp[k]) if (trades_ok and cnt[k]) else "")
        v = lambda x: "" if x is None else x
        rows_out.append([
            target.isoformat(), rec, DOW[target.weekday()], sym, mrow.get(M_PRICE, ""),
            d1, d4, dd, sorou, mrow.get(M_SWING, ""),
            nyc.strftime("%Y-%m-%d %H:%M"), v(mk["L"]), v(mk["M"]), v(n),
            v(mk["O"]), v(mk["P"]), v(mk["Q"]), v(mk["R"]),
            v(mk["S"]), v(mk["T"]), v(mk["U"]), v(mk["V"]),
            mrow.get(M_SPOS, ""), v(mk["X"]), mrow.get(M_VIEW, ""), v(z),
            tr("same"), tp("same"), tr("opp"), tp("opp"), tr("flat"), tp("flat"),
            (cnt["open"] if pos_ok else ""), (cnt["pre"] if (trades_ok or pos_ok) else ""),
            "／".join(txt) if (trades_ok or pos_ok) else "",
            created, VERSION,
        ])

    # 損益の向き（v1.01）：窓の中で建てて決済した取引の「合計損益」（手数料・スワップ込み）を、口座を分けず・2口座の重なりも
    # そのまま足して、向きだけを出す。金額は出さない。取引が0本・読めない値があるときは出さない（None）
    pl_sign = None
    if trades_ok and (tot["same"] + tot["opp"] + tot["flat"]) > 0:
        vals = [pl for (t, pl) in pl_rows if rec_t <= t < nyc]
        if vals and all(v is not None for v in vals):
            total = sum(vals)
            pl_sign = "プラス" if total > 0 else "マイナス" if total < 0 else "ゼロ"
        else:
            notes_add("合計損益が読めない取引があるため、損益の向きは出していない")

    result["status"] = "ok"
    summary = {"marks": dict(marks), "trades_ok": trades_ok, "positions_ok": pos_ok, "pl_sign": pl_sign,
               "same": {"count": tot["same"], "pips": r1(tot_p["same"])},
               "opp": {"count": tot["opp"], "pips": r1(tot_p["opp"])},
               "flat": {"count": tot["flat"], "pips": r1(tot_p["flat"])},
               "open": tot["open"], "pre": tot["pre"]}
    result["summary"] = summary
    result["rows"] = [dict(zip(HEADERS, r)) for r in rows_out]

    # ---- push（1行）
    mk_txt = [f"日足の向きどおり {marks['○']}", f"逆 {marks['×']}"]
    if marks["ほぼ横ばい"]:
        mk_txt.append(f"ほぼ横ばい {marks['ほぼ横ばい']}")
    if marks["—"]:
        mk_txt.append(f"日足が横 {marks['—']}")
    if trades_ok:
        parts = []
        for k, nm in (("same", "同じ向き"), ("opp", "逆向き"), ("flat", "日足が横")):
            if tot[k]:
                parts.append(f"{nm} {tot[k]}本 {signed(r1(tot_p[k]))}p")
        tr_txt = ("本人の取引 " + "・".join(parts)) if parts else "本人の取引なし"
        extra = []
        if pos_ok and tot["open"]:
            extra.append(f"未決済 {tot['open']}本")
        if tot["pre"]:
            extra.append(f"朝より前 {tot['pre']}本")
        if extra:
            tr_txt += f"（{'・'.join(extra)}）"
    else:
        tr_txt = "本人の取引は取得できない"
    push = f"前日 {target.month}/{target.day}（{DOW[target.weekday()]}）の答え合わせ：{'・'.join(mk_txt)}／{tr_txt}"
    key_notes = [x for x in notes if ("1時間足から作成" in x or "読み込み範囲" in x or "直前の平日" in x)]
    if key_notes:
        push += "（" + "・".join(key_notes) + "）"

    # ---- out.md
    L = [f"### 前日の答え合わせ {label}",
         f"朝の記録 {rec} → NYクローズ {nyc.strftime('%m/%d %H:%M')}（日本時間）。事実だけを並べています（売買の判断や勧めではありません）。",
         "", push, "",
         "| ペア | 朝の向き 1H/4H/日 | 朝→NYクローズ | 日足の向きどおりか | 前日高安 | 値幅÷ADR | 本人の取引 |",
         "|---|---|---|---|---|---|---|"]
    for r in rows_out:
        rr = dict(zip(HEADERS, r))
        if trades_ok:
            tt = []
            if rr["本人の取引 同じ向き（本数）"]:
                tt.append(f"同 {rr['本人の取引 同じ向き（本数）']}本 {signed(num(rr['本人の取引 同じ向き（pips）']))}")
            if rr["本人の取引 逆向き（本数）"]:
                tt.append(f"逆 {rr['本人の取引 逆向き（本数）']}本 {signed(num(rr['本人の取引 逆向き（pips）']))}")
            if rr["本人の取引 日足が横（本数）"]:
                tt.append(f"横 {rr['本人の取引 日足が横（本数）']}本 {signed(num(rr['本人の取引 日足が横（pips）']))}")
            if rr["未決済（本数）"]:
                tt.append(f"未決済 {rr['未決済（本数）']}")
            ttxt = "・".join(tt) or "—"
        else:
            ttxt = "取得できない"
        mv = rr["朝→NYクローズ（pips）"]
        L.append(f"| {rr['ペア']} | {rr['朝の向き 1時間足'] or '—'}/{rr['朝の向き 4時間足'] or '—'}/{rr['朝の向き 日足'] or '—'} | "
                 f"{signed(num(mv)) if mv != '' else '—'} | {rr['日足の向きどおりか'] or '—'} | "
                 f"{rr['前日高安との位置（NYクローズ時点）'] or '—'} | "
                 f"{(str(rr['値幅÷ADR20（%）']) + '%') if rr['値幅÷ADR20（%）'] != '' else '—'} | {ttxt} |")
    L.append("")
    L.append("**取引の明細**（建てた時刻の順。同＝朝の日足と同じ向き、逆＝逆向き、横＝日足が横）")
    if details_all:
        for when, sym, body in sorted(details_all, key=lambda x: x[0]):
            L.append(f"- {sym} {body}")
    else:
        L.append("- " + ("なし" if (trades_ok or pos_ok) else "取得できない"))
    if notes:
        L.append("")
        L.append("**注**：" + "／".join(notes))
    md_txt = "\n".join(L) + "\n"
    result["notes"] = list(notes)
    return finish(a, result, rows_out, push, md_txt)


def finish(a, result, rows_out, push, md_txt):
    result["push"] = push
    with open(a.out_rows, "w", encoding="utf-8") as f:
        json.dump({"headers": HEADERS, "rows": rows_out}, f, ensure_ascii=False, indent=1)
    if a.out_push:
        with open(a.out_push, "w", encoding="utf-8") as f:
            f.write(push + "\n")
    if a.out_md:
        with open(a.out_md, "w", encoding="utf-8") as f:
            f.write(md_txt)
    if a.out_json:
        with open(a.out_json, "w", encoding="utf-8") as f:
            json.dump(result, f, ensure_ascii=False, indent=1)
    print(f"ok: status={result['status']} target={result['target_date'] or '-'} rows={len(rows_out)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
