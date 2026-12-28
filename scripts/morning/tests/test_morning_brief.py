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
            if isinstance(obj, str):
                f.write(obj)
            else:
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


def run(feeds, mode="auto", now=NOW):
    with tempfile.TemporaryDirectory() as d:
        data = os.path.join(d, "data")
        os.mkdir(data)
        write_dir(data, feeds)
        out = {k: os.path.join(d, f"out.{k}") for k in ("json", "md", "rows", "push")}
        p = subprocess.run([sys.executable, "-I", SCRIPT, "--data", data, "--now", now.isoformat(),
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


# CFTC-COT の scripts/release_schedule.py と同じ形の写し（固定。本物の表を足してもこのテストは変わらない）
SCHEDULE_SRC = '''# -*- coding: utf-8 -*-
"""公表予定表（テスト用の写し）"""
from datetime import date
_SCHEDULE_TEXT = """
2026-12  04 11 16 18 23 30
2027-01  04* 06 08 13 15 20 22 27 29   # * は繰り下げ
2027-06  02 04 09 11 16 21* 23 25 30
2027-12  01 03 08 10 15 17 22 27* 29
"""
'''


def jst(s):
    return dt.datetime.fromisoformat(s + "+09:00")


class CotScheduleParserTest(unittest.TestCase):
    """予定表の読み方（打ち間違いで止まらない・CFTC-COT と同じ数え方）"""

    def parse(self, table):
        sys.path.insert(0, os.path.dirname(SCRIPT))
        try:
            import morning_brief
        finally:
            sys.path.pop(0)
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "s.txt")
            with open(p, "w", encoding="utf-8") as f:
                f.write('_SCHEDULE_TEXT = """\n' + table + '\n"""\n')
            return {x.isoformat(): wed for x, wed in morning_brief.load_cot_releases(p)}

    def test_marks(self):
        """金曜と、月・火に繰り下がった金曜公表だけを数える。全角・コメントも読む"""
        got = self.parse("２０２７-０１  ０４＊ ０６ ０８ 12* 14*   # １５\n2026-12  11 16 18")
        self.assertEqual(got, {"2026-12-11": False,                      # 週2回公表の前
                               "2026-12-16": False, "2026-12-18": True,   # 水曜公表／金曜公表
                               "2027-01-04": True, "2027-01-06": False, "2027-01-08": True,
                               "2027-01-12": True,                        # 火曜に繰り下がった金曜公表
                               "2027-01-14": False})                      # 木曜に繰り下がった水曜公表

    def test_duplicate_keeps_first(self):
        self.assertTrue(self.parse("2027-01  04* 08\n2027-01  04")["2027-01-04"])
        self.assertFalse(self.parse("2027-01  04\n2027-01  04*")["2027-01-04"])

    def test_broken_tokens_are_skipped(self):
        got = self.parse("2027-01  2224272931 99 abc 08\n99999999999999999999-01  08\nxx 01\n2027  08")
        self.assertEqual(got, {"2027-01-08": True})


class CotFreshnessTest(unittest.TestCase):
    """COT の締め日の判定（週2回公表。水曜締めの金曜公表だけを待つ）"""

    def cot_line(self, cot_date, when, schedule=SCHEDULE_SRC):
        feeds = build_feeds()
        for v in feeds["cot-feed.json"]["symbols"].values():
            v["latest"]["date"] = cot_date
        if schedule is not None:
            feeds["cot-release-schedule.txt"] = schedule
        r = run(feeds, now=jst(when))
        self.assertEqual(r["code"], 0, r["stderr"])
        line = next(x for x in r["md"].split("\n") if x.startswith("**データ**"))
        return next(x for x in line.split("／") if "COT" in x), col(r["rows"], "データの注意")[0]

    def assertFresh(self, cot_date, when, **kw):
        line, note = self.cot_line(cot_date, when, **kw)
        self.assertTrue(line.startswith("✓COT"), f"{when} {cot_date}: {line}")
        self.assertNotIn("COT", note)

    def assertStale(self, cot_date, when, expected, **kw):
        line, note = self.cot_line(cot_date, when, **kw)
        self.assertTrue(line.startswith("⚠COT"), f"{when} {cot_date}: {line}")
        self.assertIn(f"{expected} 締めの分はまだ入っていない", line)
        self.assertIn("COT", note)

    def test_week_without_friday_release(self):
        """12/28 の誤報：12/23 締めの公表予定は無いので、12/16 が最新"""
        for when in ("2026-12-28T09:52", "2026-12-31T09:52", "2027-01-04T09:52"):
            self.assertFresh("2026-12-16", when)

    def test_delayed_release_to_monday(self):
        """1/4(月) に繰り下がった公表（12/30 締め）は、日本の火曜の朝から待つ"""
        self.assertStale("2026-12-16", "2027-01-05T09:52", "2026-12-30")
        self.assertFresh("2026-12-30", "2027-01-05T09:52")
        self.assertFresh("2026-12-30", "2027-01-08T09:52")          # 1/8 の公表はまだ
        self.assertStale("2026-12-30", "2027-01-11T09:52", "2027-01-06")
        self.assertFresh("2027-06-09", "2027-06-21T09:52")          # 6/21 繰り下げの朝
        self.assertStale("2027-06-09", "2027-06-22T09:52", "2027-06-16")

    def test_ready_time(self):
        """公表日の 21:00 UTC（日本時間の翌朝6時）を過ぎてから待つ"""
        self.assertFresh("2026-12-09", "2026-12-19T05:59")
        self.assertStale("2026-12-09", "2026-12-19T06:00", "2026-12-16")

    def test_missed_release_is_still_reported(self):
        self.assertStale("2026-12-09", "2026-12-28T09:52", "2026-12-16")

    def test_monday_release_is_not_waited_for(self):
        """水曜公表（月曜締め）は待たない"""
        self.assertFresh("2026-12-16", "2026-12-24T09:52")          # 12/23(水) 公表の後

    def test_newer_than_expected_is_fine(self):
        self.assertFresh("2026-12-30", "2026-12-28T09:52")

    def test_older_pair_shows_its_own_date(self):
        """見出しの締め日と違うペアは、表の行に締め日を書く（EURJPY の欠測）"""
        feeds = build_feeds()
        for k, v in feeds["cot-feed.json"]["symbols"].items():
            v["latest"]["date"] = "2026-12-08" if k == "eurjpy" else "2026-12-16"
        r = run(feeds)
        self.assertEqual(r["code"], 0, r["stderr"])
        table = r["md"].split("### 5. COT")[1].split("### 6.")[0]
        self.assertIn("（2026-12-16 締め。", table)
        self.assertIn("| EURJPY（2026-12-08 締め） |", table)
        self.assertIn("| USDJPY |", table)                       # 同じ日付の行には書かない
        self.assertEqual(table.count(" 締め） |"), 1)
        self.assertEqual(col(r["rows"], "ペア"), PAIRS)          # シートの行は変えない
        self.assertEqual(col(r["rows"], "COT 締め日")[PAIRS.index("EURJPY")], "2026-12-08")

    def test_without_schedule_uses_age(self):
        """予定表が無い・読めない・期限切れのときは、14日より古いかだけ"""
        for schedule in (None, "壊れた内容", "_SCHEDULE_TEXT = \"\"\"\n\"\"\"\n"):
            line, note = self.cot_line("2026-12-16", "2026-12-30T09:52", schedule=schedule)   # 14日
            self.assertTrue(line.startswith("✓COT"), line)
            self.assertIn("予定表が使えないため", line)
            line, note = self.cot_line("2026-12-16", "2026-12-31T09:52", schedule=schedule)   # 15日
            self.assertTrue(line.startswith("⚠COT"), line)
            self.assertIn("15日前の分", line)
            self.assertIn("COT", note)
        line, _ = self.cot_line("2027-12-01", "2028-02-01T09:52")   # 予定表の後
        self.assertTrue(line.startswith("⚠COT"), line)
        self.assertIn("予定表が使えないため", line)

    def test_before_first_wed_release(self):
        """表にはあるが水曜締めの公表がまだ無い期間も、古さで見る"""
        line, _ = self.cot_line("2026-12-01", "2026-12-10T09:52")
        self.assertTrue(line.startswith("✓COT"), line)


if __name__ == "__main__":
    unittest.main()
