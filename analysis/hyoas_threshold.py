#!/usr/bin/env python3
"""社債の上乗せ金利（HY OAS）の順位の基準（70%）をデータで確かめる（一度きりの集計。2026-12-03）。

問い：HY OAS の過去1年での順位が高い週は、その後1週間の為替が本当に荒れていたか。2026-12-07 の記事から、
取引可否の判定は VIX と HY OAS の2つ（両方が基準以上→止める、片方→取引量を半分）になる（swing-flow SPEC 3-6b）。
その決め方の週ごとの区分（両方・片方・どちらも未満）で、翌週の振れ幅に差があるかも見る。2026-11-05 の米国債の値動きの
検証（analysis/rates_vol_threshold.py）と同じ方法・同じ物差し。

データ：
  HY OAS：ICE BofA US High Yield Index Option-Adjusted Spread（FRED の BAMLH0A0HYM2）。FRED は 2026年4月から
    この系列を直近3年分だけにしたため、まず今の FRED を取り、あわせて過去の版（ALFRED。2026年4月より前の版には
    それ以前の期間が残っている可能性がある）を幾つかの書き方で試し、取れたもののうち一番長いものを使う。
    どの取り方が通ったかは結果に書く。取れた系列どうしは、重なる日の値が一致するかを確かめる
  VIX：Cboe「VIX_History.csv」（risk.json の VIX と同じ取得先）
  米国債の値動き：米財務省（rates_vol_threshold.py と同じ。12/6 までの決め方との比較に使う）
  為替：Twelve Data の日足（analysis/fetch_fx_daily.js）
  元データは保存しない（集計の結果だけを書く）。

順位：その日を含む直近252営業日（土日の観測は除く）のうち、その日の値以下だった日の割合（記事の「過去1年での位置」と
同じ定義）。GPT（友人の資料）から受け取った順位（analysis/hyoas_gpt_ranks.json、2026-09-17〜11-30 の41日）と比べて、
計算が同じかを確かめる。

使い方：python3 analysis/hyoas_threshold.py <出力先フォルダ> <為替の日足 JSON>
標準ライブラリだけで動く。
"""
import csv
import datetime as dt
import io
import json
import math
import os
import sys
import time
import urllib.error

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import rates_vol_threshold as rv  # noqa: E402

SERIES = "BAMLH0A0HYM2"
HY_SOURCES = [
    ("FRED（今の版）", f"https://fred.stlouisfed.org/graph/fredgraph.csv?id={SERIES}"),
    ("FRED（開始日を指定）", f"https://fred.stlouisfed.org/graph/fredgraph.csv?id={SERIES}&cosd=1996-12-31"),
    ("ALFRED（2026-03-31の版・vintage_date）",
     f"https://alfred.stlouisfed.org/graph/alfredgraph.csv?id={SERIES}&vintage_date=2026-03-31"),
    ("ALFRED（2026-03-31の版・系列名に日付）", f"https://alfred.stlouisfed.org/graph/alfredgraph.csv?id={SERIES}_20260331"),
    ("FRED（2026-03-31の版・系列名に日付）", f"https://fred.stlouisfed.org/graph/fredgraph.csv?id={SERIES}_20260331"),
    ("ALFRED（2026-03-31の版・fredgraph）", f"https://alfred.stlouisfed.org/graph/fredgraph.csv?id={SERIES}_20260331"),
]
HY_TH = [50, 60, 70, 80, 90, 95]


def parse_fred_csv(text):
    rows = list(csv.reader(io.StringIO(text)))
    if not rows or len(rows[0]) < 2:
        raise ValueError(f"CSV の形ではありません（先頭：{text[:80]!r}）")
    out = {}
    for r in rows[1:]:
        if len(r) < 2:
            continue
        d, v = r[0].strip(), r[1].strip()
        if v in ("", "."):
            continue
        try:
            dt.date.fromisoformat(d)
            x = float(v)
        except ValueError:
            continue
        if not 0.5 <= x <= 30:
            raise ValueError(f"値が想定外です（{d} {x}）")
        out[d] = x
    if len(out) < 200:
        raise ValueError(f"行が少なすぎます（{len(out)}）")
    return out


def fetch_hy():
    tried, got = [], []
    for label, url in HY_SOURCES:
        last = None
        t0 = time.time()
        for k in range(2):
            try:
                s = parse_fred_csv(rv.get_text(url, timeout=45))
                got.append((label, url, s))
                tried.append((label, url, f"取得できた：{min(s)}〜{max(s)}、{len(s)}行"))
                last = None
                break
            except urllib.error.HTTPError as e:
                last = f"HTTP {e.code}"
                if e.code in (400, 404):
                    break
            except Exception as e:  # noqa: BLE001
                last = f"{type(e).__name__}: {str(e)[:120]}"
            time.sleep(5 * (k + 1))
        if last:
            tried.append((label, url, f"取れなかった（{last}）"))
        print(f"{label}: {tried[-1][2]}（{time.time() - t0:.0f}秒）", flush=True)
        time.sleep(2)
    if not got:
        raise RuntimeError("HY OAS をどこからも取得できません：" + " / ".join(f"{a}: {c}" for a, _, c in tried))
    got.sort(key=lambda g: (min(g[2]), -len(g[2])))
    return got, tried


def weekdays_only(series):
    return {d: v for d, v in series.items() if dt.date.fromisoformat(d).weekday() < 5}


def common_week_signals(maps):
    """各指標の順位の表（日付→(値, 順位)）から、週ごとに「すべての指標に順位がある最後の日」を選ぶ。
    返り値：[(日付, {名前: 順位})]"""
    names = list(maps)
    days = sorted(set.intersection(*(set(m) for m in maps.values())))
    by_week = {}
    for d in days:
        y, w, _ = dt.date.fromisoformat(d).isocalendar()
        by_week[(y, w)] = d
    return [(d, {n: maps[n][d][1] for n in names}) for _, d in sorted(by_week.items())]


def share(rs, k, col=3):
    return sum(1 for r in rs if r[col] > k) / len(rs) if rs else float("nan")


def se(p, weeks):
    return math.sqrt(p * (1 - p) / max(weeks, 1))


def group_table(groups, title):
    """groups: [(名前, rows)]。rows は rv.outcomes の形 (順位, 銘柄, 週の日付, 直近比, 1年比)。"""
    lines = [f"### {title}", "",
             "| 区分 | 週数 | 銘柄×週 | 直近の物差しで1.0倍超 | 1.5倍超 | 2.0倍超 | 1年の物差しでの振れ幅（平均） | 2.0倍超（1年） |",
             "|---|---:|---:|---:|---:|---:|---:|---:|"]
    data = {}
    for name, rs in groups:
        weeks = len({r[2] for r in rs})
        if not rs:
            lines.append(f"| {name} | 0 | 0 | — | — | — | — | — |")
            continue
        a, b, c = share(rs, 1.0), share(rs, 1.5), share(rs, 2.0)
        ym = sum(r[4] for r in rs) / len(rs)
        y2 = share(rs, 2.0, 4)
        data[name] = {"weeks": weeks, "n": len(rs), "gt1": a, "gt15": b, "gt2": c, "year_mean": ym, "year_gt2": y2}
        lines.append(f"| {name} | {weeks} | {len(rs)} | {a:.1%}（±{se(a, weeks):.1%}） | {b:.1%}（±{se(b, weeks):.1%}） | "
                     f"{c:.1%}（±{se(c, weeks):.1%}） | {ym:.2f} | {y2:.1%} |")
    return lines, data


def main():
    out_dir, fx_path = sys.argv[1], sys.argv[2]
    os.makedirs(out_dir, exist_ok=True)
    got, tried = fetch_hy()
    vix = rv.fetch_vix()
    tre = rv.fetch_treasury()
    fx = rv.load_fx(fx_path)

    # 取れた系列どうしの一致（重なる日の値）
    consist = []
    base_label, _, base = got[0]
    for label, _, s in got[1:]:
        common = sorted(set(base) & set(s))
        diffs = [abs(base[d] - s[d]) for d in common]
        consist.append((label, len(common), max(diffs) if diffs else None,
                        sum(1 for x in diffs if x > 0.005)))
    # 一番長い系列（開始が最も古いもの）に、新しい日付を今の版から足す（版の後に公表された日の分）
    hy = dict(base)
    for _, _, s in got[1:]:
        for d, v in s.items():
            if d > max(base):
                hy[d] = v
    hy = weekdays_only(hy)
    hy_r = rv.simple_ranks(hy)
    vx_r = rv.simple_ranks(vix)
    rate_r = rv.rates_vol_ranks(tre)

    md = ["# 社債の上乗せ金利（HY OAS）の基準（70%）の検証", "",
          f"作成：{dt.datetime.utcnow():%Y-%m-%d %H:%M} UTC。データ：HY OAS は ICE BofA US High Yield Index Option-Adjusted Spread"
          f"（FRED {SERIES}）、VIX は Cboe、米国債の値動きは米財務省、為替は Twelve Data の日足。", "",
          "## 0. HY OAS の取得", "", "| 取り方 | 結果 |", "|---|---|"]
    md += [f"| {a} | {c} |" for a, _, c in tried]
    md += ["", f"使った系列：{base_label}（{min(base)}〜{max(base)}）" +
           (f"。それより新しい日は {', '.join(l for l, _, _ in got[1:])} から足した" if len(got) > 1 else ""), ""]
    if consist:
        md += ["| 比べた系列 | 重なる日数 | 値の差の最大 | 0.005超の差がある日数 |", "|---|---:|---:|---:|"]
        md += [f"| {l} | {n} | {m if m is None else f'{m:.3f}'} | {k} |" for l, n, m, k in consist]
        md.append("")
    md += [f"順位がある期間：HY OAS {min(hy_r)}〜{max(hy_r)}（{len(hy_r)}営業日）、VIX {min(vx_r)}〜{max(vx_r)}、"
           f"米国債の値動き {min(rate_r)}〜{max(rate_r)}。", ""]

    # 1. 計算の再現（GPT の順位と比べる）
    gpt = json.load(open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "hyoas_gpt_ranks.json"), encoding="utf-8"))
    pairs = [(d, g, hy_r[d][1], hy_r[d][0]) for d, g in sorted(gpt.items()) if d in hy_r]
    md += ["## 1. 計算の再現（この集計の順位と、GPT〈友人の資料〉から受け取った順位）", ""]
    if pairs:
        same70 = sum(1 for _, g, m, _ in pairs if (g >= 70) == (m >= 70))
        mx = max(abs(g - m) for _, g, m, _ in pairs)
        md += [f"比べた日数 {len(pairs)}（受け取った {len(gpt)} 日のうち、この集計に値がある日）、順位の差の最大 {mx:.1f}、"
               f"70%以上かの判定の一致 {same70}/{len(pairs)}。", "",
               "| 日付 | GPT | この集計 | HY OAS（%） |", "|---|---:|---:|---:|"]
        md += [f"| {d} | {g} | {m} | {v:.2f} |" for d, g, m, v in pairs]
    else:
        md.append("比べられる日がありません。")
    md.append("")

    # 2. 基準を超える日の割合と続く長さ
    md += ["## 2. 基準を超える日の割合と、超えた状態が続く長さ", "",
           "| 指標 | 基準 | 基準以上の日の割合 | 続いた回数 | 続いた長さの中央値（営業日） | 最長（営業日） | 20営業日以上続いた回数 |",
           "|---|---:|---:|---:|---:|---:|---:|"]
    for name, m, ths in (("HY OAS", hy_r, [70, 80, 90, 95]), ("VIX", vx_r, [70])):
        for th in ths:
            runs, sh = rv.run_lengths(m, th)
            med = sorted(runs)[len(runs) // 2] if runs else 0
            md.append(f"| {name} | {th}% | {sh:.1%} | {len(runs)} | {med} | {max(runs) if runs else 0} | "
                      f"{sum(1 for r in runs if r >= 20)} |")
    md.append("")

    # 3. HY OAS の順位の帯ごと（rates_vol_threshold と同じ表）
    rv.THRESHOLDS = HY_TH
    rows_hy = rv.outcomes(fx, rv.week_signals(hy_r))
    md += ["## 3. 順位の帯ごとの、翌週の為替の振れ幅（8銘柄）", "",
           "「直近の物差しで2.0倍超」＝週の初めの値から、直近20営業日の値動きから見込む1週間の幅（σ）の2倍を越えて振れた週の"
           "割合（記事の❶保守的の損切りの深さ）。1.5倍は❷通常の損切りの深さ。向きは問わない。括弧の±は週の数から見た目安の誤差。", ""]
    l1, d1 = rv.summarize(rows_hy, "HY OAS の順位（週の最後の日）")
    md += l1 + [""]
    # 同じ期間の VIX（比べやすさのため、HY OAS の順位がある期間に絞る）
    lo_date = min(hy_r)
    vx_sub = {d: v for d, v in vx_r.items() if d >= lo_date}
    rv.THRESHOLDS = [70, 80, 90, 95]
    l2, d2 = rv.summarize(rv.outcomes(fx, rv.week_signals(vx_sub)), f"VIX の順位（同じ期間：{lo_date}〜）")
    md += l2 + [""]
    rt_sub = {d: v for d, v in rate_r.items() if d >= lo_date}
    rv.THRESHOLDS = [80, 90]
    l3, d3 = rv.summarize(rv.outcomes(fx, rv.week_signals(rt_sub)), f"米国債の値動きの順位（同じ期間：{lo_date}〜）")
    md += l3 + [""]

    # 4. 決め方の区分ごと（同じ週の VIX・HY OAS・米国債の値動き）
    sig = common_week_signals({"VIX": vx_r, "HY": hy_r, "RATE": rate_r})
    def rows_for(pred):
        return rv.outcomes(fx, [(d, 0) for d, r in sig if pred(r)])
    new_groups = [
        ("新：両方が基準以上（止める）", rows_for(lambda r: r["VIX"] >= 70 and r["HY"] >= 70)),
        ("新：片方だけ（取引量を半分）", rows_for(lambda r: (r["VIX"] >= 70) != (r["HY"] >= 70))),
        ("　うち HY OAS だけ", rows_for(lambda r: r["HY"] >= 70 and r["VIX"] < 70)),
        ("　うち VIX だけ", rows_for(lambda r: r["VIX"] >= 70 and r["HY"] < 70)),
        ("新：どちらも未満", rows_for(lambda r: r["VIX"] < 70 and r["HY"] < 70)),
    ]
    def n_old(r):
        return (r["VIX"] >= 70) + (r["HY"] >= 70) + (r["RATE"] >= 80)
    old_groups = [
        ("旧：2つ以上（止める）", rows_for(lambda r: n_old(r) >= 2)),
        ("旧：1つ（取引量を半分）", rows_for(lambda r: n_old(r) == 1)),
        ("旧：0", rows_for(lambda r: n_old(r) == 0)),
        ("旧は止める・新は止めない週", rows_for(lambda r: n_old(r) >= 2 and not (r["VIX"] >= 70 and r["HY"] >= 70))),
        ("旧も新も止める週", rows_for(lambda r: r["VIX"] >= 70 and r["HY"] >= 70)),
    ]
    md += ["## 4. 決め方の区分ごとの、翌週の為替の振れ幅", "",
           f"同じ週の VIX・HY OAS・米国債の値動きの順位がそろう週（{sig[0][0] if sig else '—'}〜）。"
           "イベント警戒と中立の数は入れていない（過去の値が無いため）。", ""]
    l4, d4 = group_table(new_groups, "12/7 からの決め方（VIX 70%・HY OAS 70%）")
    l5, d5 = group_table(old_groups, "12/6 までの決め方（VIX 70%・米国債の値動き 80%・HY OAS 70%）")
    md += l4 + [""] + l5 + [""]

    # 5. 期間を分けて（HY OAS 70%）
    md += ["## 5. 期間を分けた比較（HY OAS、基準70%・90%）", "",
           "| 期間 | 基準 | 以上の週 | 未満の週 | 2.0倍超（以上） | 2.0倍超（未満） | 1年比の平均（以上） | 1年比の平均（未満） |",
           "|---|---:|---:|---:|---:|---:|---:|---:|"]
    years = sorted({r[2][:4] for r in rows_hy})
    spans = []
    if years:
        y0, y1 = int(years[0]), int(years[-1])
        if y1 - y0 >= 9:
            spans = [(f"{y0}", "2012"), ("2013", "2019"), ("2020", f"{y1}")]
        else:
            spans = [(str(y), str(y)) for y in range(y0, y1 + 1)]
    for a, b in spans:
        sub = [r for r in rows_hy if a <= r[2][:4] <= b]
        for th in (70, 90):
            hi_ = [r for r in sub if r[0] >= th]
            lo_ = [r for r in sub if r[0] < th]
            if not hi_ or not lo_:
                continue
            md.append(f"| {a}〜{b} | {th}% | {len({r[2] for r in hi_})} | {len({r[2] for r in lo_})} | {share(hi_, 2.0):.1%} | "
                      f"{share(lo_, 2.0):.1%} | {sum(r[4] for r in hi_)/len(hi_):.2f} | {sum(r[4] for r in lo_)/len(lo_):.2f} |")
    md.append("")

    # 6. 銘柄ごと（HY OAS 70%）
    md += ["## 6. 銘柄ごと（HY OAS、基準70%）", "",
           "| 銘柄 | 2.0倍超（70%以上） | 2.0倍超（70%未満） | 1年比の平均（以上） | 1年比の平均（未満） |", "|---|---:|---:|---:|---:|"]
    for p in rv.PAIRS:
        hi_ = [r for r in rows_hy if r[1] == p and r[0] >= 70]
        lo_ = [r for r in rows_hy if r[1] == p and r[0] < 70]
        if hi_ and lo_:
            md.append(f"| {p} | {share(hi_, 2.0):.1%} | {share(lo_, 2.0):.1%} | {sum(r[4] for r in hi_)/len(hi_):.2f} | "
                      f"{sum(r[4] for r in lo_)/len(lo_):.2f} |")
    md.append("")

    open(os.path.join(out_dir, "hyoas_threshold.md"), "w", encoding="utf-8").write("\n".join(md) + "\n")
    with open(os.path.join(out_dir, "hyoas_threshold.json"), "w", encoding="utf-8") as f:
        json.dump({"hy_source": base_label, "hy_range": [min(hy), max(hy)], "tried": [[a, c] for a, _, c in tried],
                   "hyoas": {f"{lo}-{hi}": v for (lo, hi), v in d1.items()},
                   "vix_same_period": {f"{lo}-{hi}": v for (lo, hi), v in d2.items()},
                   "rates_vol_same_period": {f"{lo}-{hi}": v for (lo, hi), v in d3.items()},
                   "rule_new": d4, "rule_old": d5}, f, ensure_ascii=False, indent=1)
    print("\n".join(md))


if __name__ == "__main__":
    try:
        main()
    except Exception as e:  # noqa: BLE001
        import traceback
        tb = traceback.format_exc().strip().splitlines()
        print(f"::error::{type(e).__name__}: {e} | {' / '.join(x.strip() for x in tb[-6:])}"[:3000])
        sys.exit(1)
