"""朝の分析（morning_brief.py）の試験。Python 3 の標準ライブラリだけで動く。

使い方（リポジトリの一番上で）:
    python3 -m unittest discover -s scripts/morning/tests -v

データは作り物（乱数を固定した値動き）で、本物の口座・シートの値は使わない。
v1.04（2026-12-02）：rates.json の spread・change_5d が null の日に、383行目で止まった件の再発防止。
"""
import copy
import csv
import datetime as dt
import json
import os
import random
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(os.path.dirname(HERE), "morning_brief.py")
JST = dt.timezone(dt.timedelta(hours=9))
NOW = dt.datetime(2026, 12, 2, 9, 53, tzinfo=JST)          # 12/2（水）9:53。止まった朝と同じ時刻
PAIRS = ["USDJPY", "EURUSD", "GBPUSD", "AUDUSD", "NZDUSD", "USDCAD", "USDCHF", "EURGBP", "EURJPY"]
BASE = {"USDJPY": 155.0, "EURUSD": 1.16, "GBPUSD": 1.32, "AUDUSD": 0.66, "NZDUSD": 0.57,
        "USDCAD": 1.40, "USDCHF": 0.80, "EURGBP": 0.88, "EURJPY": 180.0}
COT_SLUGS = ["usdjpy", "eurusd", "gbpusd", "audusd", "eurjpy"]


def _walk(rng, start, n, step):
    xs, x = [], start
    for _ in range(n):
        x += rng.gauss(0, step)
        xs.append(x)
    return xs


def build_feeds():
    """morning_brief.py が読む JSON を、12/2 9:53 の形で作る（中身は作り物）"""
    rng = random.Random(1202)
    iso = lambda t: t.isoformat(timespec="seconds")
    h1, intraday_pairs, latest_pairs, mtf_syms = {}, {}, {}, []
    last_bar = dt.datetime(2026, 12, 2, 8, 0, tzinfo=JST)
    for sym in PAIRS:
        p0 = BASE[sym]
        step = p0 * 0.0008
        closes = _walk(rng, p0, 500, step)
        bars = []
        for i, c in enumerate(closes):
            t = last_bar - dt.timedelta(hours=499 - i)
            o = closes[i - 1] if i else c
            bars.append({"time_jst": t.strftime("%Y-%m-%d %H:%M"), "o": round(o, 5),
                         "h": round(max(o, c) + step * 0.4, 5), "l": round(min(o, c) - step * 0.4, 5), "c": round(c, 5)})
        h1[sym] = bars
        price = round(closes[-1] + step * 0.2, 5)
        intraday_pairs[sym] = {"price": price, "adr_used_pct": 40.0, "price_zone": "Pivot_to_R1"}
        latest_pairs[sym] = {"sessionDate": "2026-12-01", "prevHigh": round(price + step * 5, 5),
                             "prevLow": round(price - step * 5, 5), "prevClose": round(price - step, 5),
                             "pivot": round(price, 5), "r1": round(price + step * 3, 5), "s1": round(price - step * 3, 5),
                             "adr20Pips": 80.0}
        mtf_syms.append({"symbol": sym, "monthly": {"direction": "↑"}, "weekly": {"direction": "↑"},
                         "daily": {"direction": "↓"}, "alignment_score": "2/3 Up", "swing_status": "Conditional Swing Candidate"})
    sent = {k: {"value": v, "change": 0.01, "changePct": 0.1} for k, v in
            (("DXY", 99.5), ("US10Y", 4.1), ("VIX", 16.2), ("US500", 6800.0))}
    feeds = {
        "intraday.json": {"as_of": iso(NOW - dt.timedelta(minutes=3)), "session_date": "2026-12-01",
                          "sentiment": sent, "pairs": intraday_pairs},
        "h1-bars.json": {"as_of": iso(NOW - dt.timedelta(minutes=3)), "pairs": h1},
        "latest.json": {"sessionDate": "2026-12-01", "pairs": latest_pairs},
        "mtf-feed.json": {"status": "ok", "data_base_date": "2026-12-01", "symbols": mtf_syms},
        "risk.json": {"vix": {"date": "2026-12-01", "rank_pct": 40.0, "count_le": 100, "window": 250}},
        # 12/2 9:51 の rates.json と同じ形：米2年が取れず stale、spread・change_5d が null
        "rates.json": {
            "as_of": "2026-12-02T09:51:11+09:00",
            "us2y": {"date": "2026-11-30", "value": 4.74, "stale": True, "fresh": False},
            "jp2y": {"date": "2026-12-01", "value": 1.81, "fresh": True},
            "spread": None, "change_5d": None,
            "judgment": {"available": False, "label": "判定できません",
                         "reason": "米2年は取得に失敗したため前回の値のまま（stale。日付 2026-11-30）"},
        },
        "economic-calendar.json": {"date": "2026-12-02", "events": [
            {"time_jst": "22:15", "datetime_jst": "2026-12-02T22:15:00+09:00", "currency": "USD", "impact": "High",
             "event": "ADP Non-Farm Employment Change", "forecast": "", "previous": ""}]},
        "daytrade-plan.json": {"plan_date": "2026-12-02", "run": "status", "order_ok": False, "banners": [],
                               "summary": {"rejections_text": ""}, "designs": [{"generated_at": "2026-12-02T07:05:00+09:00"}]},
        "cot-feed.json": {"symbols": {s: {"latest": {"date": "2026-11-24"},
                                          "state": {"percentile_all": 50.0, "bias": "neutral", "side": "long",
                                                    "momentum_label": "横ばい"},
                                          "weekly_move": {"judgment": "一致"}} for s in COT_SLUGS}},
    }
    return feeds


def write_dir(d, feeds):
    rng = random.Random(7)
    for name, obj in feeds.items():
        if obj is _MISSING:
            continue
        with open(os.path.join(d, name), "w", encoding="utf-8") as f:
            json.dump(obj, f, ensure_ascii=False)
    for sym in PAIRS:   # 日足（NY17時区切り）
        p0 = BASE[sym]
        closes = _walk(rng, p0, 300, p0 * 0.004)
        day = dt.date(2026, 12, 1) - dt.timedelta(days=299)
        with open(os.path.join(d, f"ny-daily-{sym}.csv"), "w", encoding="utf-8", newline="") as f:
            w = csv.writer(f)
            w.writerow(["date_ny", "open", "high", "low", "close", "bars", "last_bar_ny"])
            for i, c in enumerate(closes):
                o = closes[i - 1] if i else c
                w.writerow([(day + dt.timedelta(days=i)).isoformat(), o, max(o, c) * 1.001, min(o, c) * 0.999, c, 24, "16:00"])
    with open(os.path.join(d, "levels.csv"), "w", encoding="utf-8", newline="") as f:
        w = csv.writer(f)
        w.writerow(["symbol", "date", "upper2", "upper1", "lower1", "lower2"])
        for sym in PAIRS:
            p = BASE[sym]
            w.writerow([sym, "2026-11-30", p * 1.04, p * 1.02, p * 0.98, p * 0.96])
    with open(os.path.join(d, "log.csv"), "w", encoding="utf-8", newline="") as f:
        f.write("plan_date,generated_at,run,setup,symbol,side,entry_low,entry_high,sl_a,tp_a,sl_b,tp_b,rr_a,rr_b,expires_at,reached\n")


_MISSING = object()


def run(feeds, mode="auto"):
    with tempfile.TemporaryDirectory() as d:
        data = os.path.join(d, "data")
        os.mkdir(data)
        write_dir(data, feeds)
        out = {k: os.path.join(d, f"out.{k}") for k in ("json", "md", "rows", "push")}
        p = subprocess.run([sys.executable, "-I", SCRIPT, "--data", data, "--now", NOW.isoformat(),
                            "--out-json", out["json"], "--out-md", out["md"], "--out-rows", out["rows"],
                            "--out-push", out["push"], "--mode", mode], capture_output=True, text=True)
        res = {"code": p.returncode, "stderr": p.stderr}
        if p.returncode == 0:
            with open(out["rows"], encoding="utf-8") as f:
                res["rows"] = json.load(f)
            with open(out["md"], encoding="utf-8") as f:
                res["md"] = f.read()
            with open(out["push"], encoding="utf-8") as f:
                res["push"] = f.read()
        return res


def col(rows, name):
    return [r[rows["headers"].index(name)] for r in rows["rows"]]


class RatesNullTest(unittest.TestCase):
    def test_spread_null_like_1202(self):
        """12/2 の形（米2年 stale、spread・change_5d が null）で最後まで動く"""
        r = run(build_feeds())
        self.assertEqual(r["code"], 0, r["stderr"])
        rows = r["rows"]
        self.assertEqual(len(rows["headers"]), 50)
        self.assertEqual(len(rows["rows"]), 9)
        self.assertTrue(all(len(x) == 50 for x in rows["rows"]))
        self.assertEqual(col(rows, "日米2年金利差"), [""] * 9)                 # AL は空欄
        for note in col(rows, "データの注意"):                                  # AO に米2年の注意
            self.assertIn("米2年は前回の値のまま", note)
        self.assertIn("差 —", r["md"])
        self.assertIn("⚠日米2年金利", r["md"])
        self.assertEqual(rows["headers"][41:44], ["本人の見立て", "メモ", "版"])  # AP・AQ・AR の位置は変えない

    def test_spread_present(self):
        """金利差がある日は今までどおり AL に入る"""
        f = build_feeds()
        f["rates.json"].update({"us2y": {"date": "2026-12-01", "value": 4.70, "fresh": True},
                                "spread": {"date": "2026-12-01", "value": 2.89},
                                "change_5d": {"spread": {"value_bp": -3.0}},
                                "judgment": {"label": "はっきりしない"}})
        r = run(f)
        self.assertEqual(r["code"], 0, r["stderr"])
        self.assertEqual(col(r["rows"], "日米2年金利差"), [2.89] * 9)
        self.assertIn("差 2.890%pt（2026-12-01）", r["md"])

    def test_chat_mode(self):
        r = run(build_feeds(), mode="chat")
        self.assertEqual(r["code"], 0, r["stderr"])


class NullBlocksTest(unittest.TestCase):
    """主な JSON の各ブロックが null・空・ファイルなしでも止まらない"""

    NESTED = [  # (ファイル, キーの並び)
        ("intraday.json", ["sentiment", "VIX"]), ("intraday.json", ["sentiment", "DXY"]),
        ("intraday.json", ["pairs", "USDJPY"]), ("h1-bars.json", ["pairs", "USDJPY"]),
        ("latest.json", ["pairs", "USDJPY"]), ("cot-feed.json", ["symbols", "usdjpy"]),
        ("cot-feed.json", ["symbols", "usdjpy", "latest"]), ("cot-feed.json", ["symbols", "eurusd", "state"]),
        ("rates.json", ["us2y"]), ("rates.json", ["jp2y"]), ("rates.json", ["judgment"]),
        ("daytrade-plan.json", ["summary"]), ("daytrade-plan.json", ["designs"]),
        ("economic-calendar.json", ["events"]), ("mtf-feed.json", ["symbols"]),
    ]

    def check(self, feeds, label):
        r = run(feeds)
        self.assertEqual(r["code"], 0, f"{label}\n{r['stderr']}")
        self.assertEqual(len(r["rows"]["rows"]), 9, label)
        self.assertTrue(all(len(x) == 50 for x in r["rows"]["rows"]), label)

    def test_top_level_keys_null(self):
        base = build_feeds()
        for name, obj in base.items():
            for key in obj:
                with self.subTest(file=name, key=key):
                    f = copy.deepcopy(base)
                    f[name][key] = None
                    self.check(f, f"{name}:{key}=null")

    def test_nested_null(self):
        base = build_feeds()
        for name, keys in self.NESTED:
            with self.subTest(file=name, keys=keys):
                f = copy.deepcopy(base)
                o = f[name]
                for k in keys[:-1]:
                    o = o[k]
                o[keys[-1]] = None
                self.check(f, f"{name}:{'.'.join(keys)}=null")

    def test_whole_file_null_or_missing(self):
        base = build_feeds()
        for name in base:
            for v, lab in ((None, "null"), (_MISSING, "ファイルなし")):
                with self.subTest(file=name, case=lab):
                    f = copy.deepcopy(base)
                    f[name] = v
                    self.check(f, f"{name}={lab}")


if __name__ == "__main__":
    unittest.main()
