#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""朝の分析レポート（1枚の HTML）をつくる。v1.03（Python 3・標準ライブラリだけ）

入力は「朝の分析」タブの中身（見出し＋行）。計算はしない。記録された値を、決まったひな形に差し込むだけ。
  - 値・向き・区分は記録のまま（丸め直し・言い換え・並べ替えをしない）
  - 空欄は空欄のまま（前の回の値や推測で埋めない）
  - 1つの報告に使うのは、同じ「日付」と同じ「記録日時」の9行だけ（新旧を混ぜない）
  - 今日の分が無い・そろっていないときは、その状態と最終更新の時刻を出し、古い記録は「最新」として見せない

使い方：
  python3 report.py --rows sheet.json --out index.html --out-status status.json
    --rows        {"headers": [...], "rows": [[...], ...]}、または Sheets の {"values": [[見出し], [行], ...]}
    --now         "YYYY-MM-DD HH:MM"（日本時間。省略時は今）
    --expect-date 報告の対象の日付（省略時は、--now 以前でいちばん近い平日）
    --source      出典の一文
    --fail-note   今日の更新が失敗したときに、状態の説明に足す一文
    --review      「答え合わせ」タブの見出しと直近の行（v1.01。省略したときは今までどおり）
                  NYクローズを過ぎたいちばん新しい平日（平日の朝は前の営業日、土日・月曜の朝は金曜）の
                  9行がそろっていれば「前日の答え合わせ」の節を出す（v1.03）。
                  ここだけは、取引の本数と pips の列を足し算した合計の1行をつくる（ほかは計算しない）
"""
import argparse
import collections
import datetime as dt
import hashlib
import html
import json
import os
import re
import sys
from zoneinfo import ZoneInfo

VERSION = "1.03"
JST = dt.timezone(dt.timedelta(hours=9))
DOW = "月火水木金土日"
EXPECTED = ["USDJPY", "EURUSD", "GBPUSD", "AUDUSD", "NZDUSD", "USDCAD", "USDCHF", "EURGBP", "EURJPY"]
GRACE_HM = "10:10"   # 平日のこの時刻を過ぎても今日の分が無ければ「未更新」とみなす（画面側の判定）


def cell(v):
    """シートの表示値はそのまま。数値で来たときだけ、シートの表示に近い文字にする"""
    if v is None:
        return ""
    if isinstance(v, bool):
        return str(v)
    if isinstance(v, float):
        s = repr(v)
        return s[:-2] if s.endswith(".0") else s
    return str(v)


def load_table(path):
    with open(path, encoding="utf-8") as f:
        raw = json.load(f)
    if isinstance(raw, dict) and "values" in raw:
        vals = raw["values"]
        headers, rows = (vals[0], vals[1:]) if vals else ([], [])
    elif isinstance(raw, dict):
        headers, rows = raw.get("headers") or [], raw.get("rows") or []
    else:
        headers, rows = (raw[0], raw[1:]) if raw else ([], [])
    headers = [cell(h) for h in headers]
    out = []
    for r in rows:
        r = [cell(x) for x in r][:len(headers)]
        r += [""] * (len(headers) - len(r))
        if any(x.strip() for x in r):
            out.append(r)
    return headers, out


def norm_date(s):
    m = re.match(r"\s*(\d{4})[-/](\d{1,2})[-/](\d{1,2})", s or "")
    return f"{int(m.group(1)):04d}-{int(m.group(2)):02d}-{int(m.group(3)):02d}" if m else (s or "").strip()


def md(iso):
    d = dt.date.fromisoformat(iso)
    return f"{d.month}/{d.day}（{DOW[d.weekday()]}）"


def slash(sym):
    return f"{sym[:3]}/{sym[3:]}" if len(sym) == 6 else sym


def num(s):
    try:
        return float(str(s).replace(",", "").strip())
    except ValueError:
        return None


def uniq(xs):
    seen, out = set(), []
    for x in xs:
        if x and x not in seen:
            seen.add(x)
            out.append(x)
    return out


def check_group(rows, col):
    """1組（同じ日付・同じ記録日時）が9通貨そろっているか。そろっていなければ理由を返す"""
    pairs = [r[col["ペア"]].strip() for r in rows]
    cnt = collections.Counter(pairs)
    missing = [p for p in EXPECTED if cnt[p] == 0]
    dup = [p for p in EXPECTED if cnt[p] > 1]
    extra = [p for p in cnt if p not in EXPECTED]
    why = []
    if missing:
        why.append(f"9通貨のうち{9 - len(missing)}通貨の行しかありません（無い通貨：{'・'.join(slash(p) for p in missing)}）")
    if dup:
        why.append(f"同じ通貨の行が重なっています（{'・'.join(slash(p) for p in dup)}）")
    if extra:
        why.append(f"対象外の行があります（{'・'.join(extra)}）")
    return (not why), "、".join(why)


RV_COUNT = ["本人の取引 同じ向き（本数）", "本人の取引 逆向き（本数）", "本人の取引 日足が横（本数）", "未決済（本数）",
            "朝の記録より前に建てた取引（本数）"]
RV_PIPS = {"本人の取引 同じ向き（本数）": "本人の取引 同じ向き（pips）", "本人の取引 逆向き（本数）": "本人の取引 逆向き（pips）",
           "本人の取引 日足が横（本数）": "本人の取引 日足が横（pips）"}


def prev_weekday(iso):
    d = dt.date.fromisoformat(iso) - dt.timedelta(days=1)
    while d.weekday() >= 5:
        d -= dt.timedelta(days=1)
    return d.isoformat()


def review_target(now, expect):
    """答え合わせの対象日：expect 以前の平日のうち、その日の NYクローズ（NY 17:00）を過ぎた、いちばん新しい日。
    平日の朝 → 前の営業日、土曜の朝（冬 7:00・夏 6:00 以降）・日曜・月曜の朝 → 金曜（v1.03）"""
    d = dt.date.fromisoformat(expect)
    for _ in range(14):
        if d.weekday() < 5:
            nyc = dt.datetime(d.year, d.month, d.day, 17, 0, tzinfo=ZoneInfo("America/New_York"))
            if nyc <= now:
                return d.isoformat()
        d -= dt.timedelta(days=1)
    return prev_weekday(expect)


def build_review(path, target):
    """「答え合わせ」タブから、対象日（review_target）の9行を選ぶ。合計（足し算）だけをつくる"""
    try:
        headers, rows = load_table(path)
    except (OSError, ValueError):
        return {"status": "none", "date": target, "reason": "答え合わせの行が読めません"}
    col = {h: i for i, h in enumerate(headers)}
    if "対象日" not in col or "ペア" not in col:
        return {"status": "none", "date": target, "reason": "答え合わせの見出しが読めません"}
    groups = collections.OrderedDict()
    for r in rows:
        if norm_date(r[col["対象日"]]) != target:
            continue
        k = tuple(r[col[h]].strip() for h in ("朝の記録日時", "作成日時") if h in col)
        groups.setdefault(k, []).append(r)
    good = [(k, g) for k, g in groups.items() if check_group(g, col)[0]]
    if not good:
        return {"status": "none", "date": target,
                "reason": "9ペアがそろっていません" if groups else f"{md(target)}の行が「答え合わせ」タブにありません"}
    k, g = max(good, key=lambda x: x[0])
    order = {p: i for i, p in enumerate(EXPECTED)}
    g = sorted(g, key=lambda r: order.get(r[col["ペア"]].strip(), 99))
    tot = {}
    have = False
    for h in RV_COUNT:
        if h not in col:
            continue
        vals = [num(r[col[h]]) for r in g]
        if any(v is not None for v in vals):
            have = True
        n = sum(v for v in vals if v is not None)
        p = None
        if h in RV_PIPS and RV_PIPS[h] in col:
            p = round(sum(num(r[col[RV_PIPS[h]]]) or 0 for r in g), 1)
        tot[h] = {"count": int(n), "pips": p}
    return {"status": "ok", "date": target, "recorded_at": k[0] if k else "", "created_at": k[1] if len(k) > 1 else "",
            "headers": headers, "rows": g, "totals": tot if have else None,
            "nyc": next((r[col["NYクローズ（日本時間）"]] for r in g if "NYクローズ（日本時間）" in col), "")}


def build_points(rows, col):
    """要点。記録された値をそのまま並べるだけ（朝の通知と同じ言い方・同じ区切り）"""
    def v(r, name):
        return r[col[name]] if name in col else ""
    pts = []
    for word in ("上", "下"):
        xs = [slash(v(r, "ペア")) for r in rows if v(r, "向き 1時間足") == v(r, "向き 4時間足") == v(r, "向き 日足") == word]
        if xs:
            pts.append(f"1時間足・4時間足・日足の向きがそろって{word}：" + "・".join(xs))
    xs = [f"{slash(v(r, 'ペア'))}（{v(r, '週σの中の位置（σ）')}σ）" for r in rows
          if num(v(r, "週σの中の位置（σ）")) is not None and abs(num(v(r, "週σの中の位置（σ）"))) >= 1]
    if xs:
        pts.append("今週の±1σの外にいる：" + "・".join(xs))
    xs = [f"{slash(v(r, 'ペア'))}（{v(r, '当日の値幅消化率%')}%）" for r in rows
          if num(v(r, "当日の値幅消化率%")) is not None and num(v(r, "当日の値幅消化率%")) >= 70]
    if xs:
        pts.append("当日の値幅をADRの70%以上使った：" + "・".join(xs))
    xs = [f"{slash(v(r, 'ペア'))}（{v(r, '週明けの窓（pips）')}p）" for r in rows
          if num(v(r, "週明けの窓（pips）")) is not None and abs(num(v(r, "週明けの窓（pips）"))) >= 10]
    if xs:
        pts.append("週明けの窓が10pips以上：" + "・".join(xs))
    ev = []
    for r in rows:
        t = v(r, "今日の重要指標")
        if t and t != "なし":
            ev += [x.strip() for x in t.split(" / ") if "★" in x]
    ev = sorted(uniq(ev), key=lambda x: [int(n) for n in re.findall(r"^(\d{1,2}):(\d{2})", x)[0]] if re.match(r"^\d{1,2}:\d{2}", x) else [99, 99])
    if ev:
        pts.append("今日の重要度 高（★）の指標：" + "・".join(x.replace("★", "").strip() for x in ev))
    plans = [(slash(v(r, "ペア")), v(r, "デイトレプランの候補")) for r in rows]
    blank = [p for p, t in plans if t == ""]
    some = [f"{p} {t}" for p, t in plans if t not in ("", "なし")]
    if some:
        pts.append("デイトレプランの候補（記録の時点）：" + "／".join(some))
    elif not blank:
        pts.append(f"デイトレプランの候補（記録の時点）：全{len(plans)}通貨「なし」")
    if blank:
        pts.append("デイトレプランの候補が空欄：" + "・".join(blank))
    return pts


def build_cautions(rows, col):
    if "データの注意" not in col:
        return []
    owners = collections.OrderedDict()
    for r in rows:
        for note in [x.strip() for x in r[col["データの注意"]].split(" / ") if x.strip()]:
            owners.setdefault(note, []).append(slash(r[col["ペア"]]))
    return [n if len(ps) == len(rows) else f"{n}（対象：{'・'.join(ps)}）" for n, ps in owners.items()]


def main():
    ap = argparse.ArgumentParser(description="朝の分析レポート（HTML）をつくる")
    ap.add_argument("--rows", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--out-status")
    ap.add_argument("--template", default=os.path.join(os.path.dirname(os.path.abspath(__file__)), "report_template.html"))
    ap.add_argument("--now")
    ap.add_argument("--expect-date")
    ap.add_argument("--source", default="スプレッドシート「MT4取引記録」の「朝の分析」タブ")
    ap.add_argument("--fail-note", default="")
    ap.add_argument("--review", help="「答え合わせ」タブの見出しと直近の行（v1.01）")
    a = ap.parse_args()

    now = dt.datetime.strptime(a.now, "%Y-%m-%d %H:%M").replace(tzinfo=JST) if a.now else dt.datetime.now(JST)
    headers, rows = load_table(a.rows)
    col = {h: i for i, h in enumerate(headers)}
    for need in ("日付", "記録日時", "ペア"):
        if need not in col:
            print(f"ng: 見出しに「{need}」がありません", file=sys.stderr)
            sys.exit(2)

    # 1回の更新分＝同じ日付・同じ記録日時の行
    groups = collections.OrderedDict()
    for r in rows:
        r[col["日付"]] = norm_date(r[col["日付"]])
        groups.setdefault((r[col["日付"]], r[col["記録日時"]].strip()), []).append(r)
    checked = [(k, g) + check_group(g, col) for k, g in groups.items()]   # (キー, 行, そろっているか, 理由)

    if a.expect_date:
        expect = a.expect_date
    else:
        d = now.date()
        while d.weekday() >= 5:
            d -= dt.timedelta(days=1)
        expect = d.isoformat()

    todays = [c for c in checked if c[0][0] == expect]
    ok_today = [c for c in todays if c[2]]
    extra_caution = []
    if ok_today:
        status, reason = "ok", ""
        chosen = max(ok_today, key=lambda c: c[0][1])
        if len(todays) > 1:
            extra_caution.append(f"{md(expect)}の記録が{len(todays)}組あります。記録日時がいちばん新しい、そろった1組だけを表示しています")
        head = text = ""
    else:
        older = [c for c in checked if c[2] and c[0][0] < expect]
        chosen = max(older, key=lambda c: (c[0][0], c[0][1])) if older else None
        if todays:
            status = "incomplete"
            reason = "／".join(uniq([c[3] for c in todays] + ([f"記録日時が{len(todays)}種類あります（新旧が混ざっています）"] if len(todays) > 1 else [])))
            head = f"{md(expect)}の更新は完了していません。"
            text = reason + "。そろっていない記録は表示していません。"
        else:
            status = "not_updated"
            reason = f"{md(expect)}の行が「朝の分析」タブにありません"
            head = f"{md(expect)}の分は、まだ記録されていません。"
            text = "朝の更新が動いていないか、失敗しています。"
        if a.fail_note:
            text += a.fail_note.rstrip("。") + "。"

    batch = None
    points, cautions = [], []
    if chosen:
        (b_date, b_rec), b_rows = chosen[0], chosen[1]
        order = {p: i for i, p in enumerate(EXPECTED)}
        b_rows = sorted(b_rows, key=lambda r: order.get(r[col["ペア"]].strip(), 99))
        g = lambda name: uniq([r[col[name]].strip() for r in b_rows]) if name in col else []
        batch = {
            "id": b_rec if b_rec.startswith(b_date) else f"{b_date} {b_rec}", "date": b_date, "recorded_at": b_rec,
            "price_time": "・".join(g("現在値の時刻")), "cot_date": "・".join(g("COT 締め日")),
            "version": "・".join(g("版")), "headers": headers, "rows": b_rows,
        }
        points = build_points(b_rows, col)
        cautions = build_cautions(b_rows, col) + extra_caution

    review = build_review(a.review, review_target(now, expect)) if a.review else None

    with open(a.template, encoding="utf-8") as f:
        tpl = f.read()
    key_parts = [VERSION, hashlib.sha256(tpl.encode("utf-8")).hexdigest(), status, expect, reason, batch]
    if review is not None:   # 答え合わせだけが変わっても作り直す
        key_parts.append(review)
    key_src = json.dumps(key_parts, ensure_ascii=False, sort_keys=True)
    key = hashlib.sha256(key_src.encode("utf-8")).hexdigest()[:16]
    data = {
        "schema": 1, "report_version": VERSION, "status": status, "status_head": head, "status_text": text,
        "expected_date": expect, "generated_at": now.strftime("%Y-%m-%d %H:%M") + " JST", "grace_hm": GRACE_HM,
        "batch": batch, "points": points, "cautions": cautions, "review": review,
        "source": a.source + (f"（{md(batch['date'])}の{len(batch['rows'])}行・{len(headers)}列）" if batch else ""),
    }
    blob = json.dumps(data, ensure_ascii=False).replace("</", "<\\/").replace("<!--", "<\\!--")
    page = (tpl.replace("__MB_KEY__", html.escape(key, quote=True))
               .replace("__MB_BATCH__", html.escape(batch["id"] if batch else "", quote=True))
               .replace("__MB_STATUS__", html.escape(status, quote=True))
               .replace("__MB_DATA__", blob))
    os.makedirs(os.path.dirname(os.path.abspath(a.out)), exist_ok=True)
    with open(a.out, "w", encoding="utf-8") as f:
        f.write(page)
    st = {"status": status, "expected_date": expect, "reason": reason, "batch_id": batch["id"] if batch else "",
          "report_key": key, "generated_at": data["generated_at"], "points": points, "cautions": cautions, "out": os.path.abspath(a.out),
          "review": (review or {}).get("status", ""), "review_date": (review or {}).get("date", "")}
    if a.out_status:
        with open(a.out_status, "w", encoding="utf-8") as f:
            json.dump(st, f, ensure_ascii=False, indent=1)
    print(f"{'ok' if status == 'ok' else 'ng'}: status={status} expect={expect} batch={st['batch_id'] or '-'} key={key} points={len(points)} review={(review or {}).get('status', '-')}")


if __name__ == "__main__":
    main()
