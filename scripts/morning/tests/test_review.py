"""前日の答え合わせ（review.py）と、報告ページの答え合わせの節（report.py --review）の試験。
Python 3 の標準ライブラリだけ。データはすべて架空（口座は "A1"・"A2"、価格は作り物）。

使い方（リポジトリの一番上で）:
    python3 -m unittest discover -s scripts/morning/tests -v
"""
import copy
import datetime as dt
import json
import os
import subprocess
import sys
import tempfile
import unittest
from zoneinfo import ZoneInfo

HERE = os.path.dirname(os.path.abspath(__file__))
REVIEW = os.path.join(os.path.dirname(HERE), "review.py")
REPORT = os.path.join(os.path.dirname(HERE), "report.py")
JST = dt.timezone(dt.timedelta(hours=9))
NY = ZoneInfo("America/New_York")
PAIRS = ["USDJPY", "EURUSD", "GBPUSD", "AUDUSD", "NZDUSD", "USDCAD", "USDCHF", "EURGBP", "EURJPY"]
BASE = {s: (150.0 if s.endswith("JPY") else 1.1) for s in PAIRS}
DAILY_DIR = {"USDJPY": "上", "EURUSD": "下", "GBPUSD": "横"}   # ほかは「上」
DOW = "月火水木金土日"
MORNING_HEADERS = ["日付", "記録日時", "曜日", "ペア", "現在値", "現在値の時刻", "向き 1時間足", "向き 4時間足", "向き 日足",
                   "MTF スイング区分", "ADR20 pips", "R1", "S1", "週σの中の位置（σ）", "週の上限1σ", "週の下限1σ",
                   "本人の見立て", "メモ", "版"]
TRADE_HEADERS = ["口座", "チケット", "ポジション番号", "建て日時（日本時間）", "決済日時（日本時間）", "銘柄", "売買", "ロット",
                 "建値", "損切り", "利確", "決済値", "pips", "損益", "決済理由", "種類", "MT4のコメント"]
POS_HEADERS = ["口座", "チケット", "出どころ", "分析対象", "銘柄", "売買", "ロット", "建てた日時", "建値", "MT4のコメント",
               "最初の損切り", "最初の利確", "決済日時"]


def pip(s):
    return 0.01 if s.endswith("JPY") else 0.0001


def nyc(d):
    return dt.datetime(d.year, d.month, d.day, 17, 0, tzinfo=NY).astimezone(JST)


def fmt(x, s):
    return f"{x:.3f}" if s.endswith("JPY") else f"{x:.5f}"


def jst(s):
    return dt.datetime.strptime(s, "%Y-%m-%d %H:%M").replace(tzinfo=JST)


def build(target, rec="09:54", close_pips=30.0, daily_row=True, overrides=None):
    """target の朝の記録（9行）と、その日の値動き（1時間足・日足）を作る。
    どのペアも：朝の価格 P、朝の後の高値 P+40・安値 P−10、終値 P+close_pips、その日の高値 P+45・安値 P−20（朝より前の足）、
    前日の高値 P+20・安値 P−30、ADR20 50、R1 P+35、S1 P−15、週±1σ P±100 pips"""
    overrides = overrides or {}
    rec_t = jst(f"{target.isoformat()} {rec}")
    end, start = nyc(target), nyc(target - dt.timedelta(days=1))
    first_after = rec_t.replace(minute=0) + dt.timedelta(hours=1)
    morning, h1, daily = [], {}, {}
    for s in PAIRS:
        p, u = BASE[s], pip(s)
        cp = overrides.get(s, {}).get("close_pips", close_pips)
        dd = DAILY_DIR.get(s, "上")
        morning.append([target.isoformat(), f"{target.isoformat()} {rec} JST", DOW[target.weekday()], s, fmt(p, s), "9:50",
                        dd, dd, dd, "本命", "50", fmt(p + 35 * u, s), fmt(p - 15 * u, s), "0", fmt(p + 100 * u, s),
                        fmt(p - 100 * u, s), overrides.get(s, {}).get("view", ""), "", "1.04"])
        bars = []
        t = start - dt.timedelta(hours=30)
        while t <= end + dt.timedelta(hours=1):
            h, l, c = p + 5 * u, p - 5 * u, p
            if start <= t < first_after - dt.timedelta(hours=1):       # 朝より前の足：その日の高値・安値
                h, l = p + 45 * u, p - 20 * u
            elif t == first_after - dt.timedelta(hours=1):              # 朝の記録を含む足（朝の後には入れない）
                h, l = p + 44 * u, p - 19 * u
            elif t == first_after + dt.timedelta(hours=5):
                h = p + 40 * u
            elif t == first_after + dt.timedelta(hours=10):
                l = p - 10 * u
            if t == end - dt.timedelta(hours=1):
                c = p + cp * u
            bars.append({"time_jst": t.strftime("%Y-%m-%d %H:%M"), "o": p, "h": round(h, 6), "l": round(l, 6), "c": round(c, 6)})
            t += dt.timedelta(hours=1)
        h1[s] = bars
        rows = [((target - dt.timedelta(days=1)).isoformat(), p, p + 20 * u, p - 30 * u, p)]
        if daily_row:
            rows.append((target.isoformat(), p, p + 45 * u, p - 20 * u, p + cp * u))
        daily[s] = rows
    return {"morning": morning, "h1": h1, "daily": daily}


def trade(acct, pos, opened, closed, sym, side, lots, pips_, sl="", tp="", reason="手動・その他", kind="デイトレード", comment=""):
    return [acct, pos, pos, opened, closed, sym, side, str(lots), "", sl, tp, "", str(pips_), "", reason, kind, comment]


def run_review(world, now, trades=None, positions=None, excludes=(), date=None, morning_extra=None, trade_headers=None):
    with tempfile.TemporaryDirectory() as d:
        data = os.path.join(d, "data")
        os.mkdir(data)
        with open(os.path.join(data, "h1-bars.json"), "w", encoding="utf-8") as f:
            json.dump({"as_of": now, "pairs": world["h1"]}, f)
        for s, rows in world["daily"].items():
            with open(os.path.join(data, f"ny-daily-{s}.csv"), "w", encoding="utf-8") as f:
                f.write("date_ny,open,high,low,close,bars,last_bar_ny\n")
                for r in rows:
                    f.write(f"{r[0]},{r[1]},{r[2]},{r[3]},{r[4]},24,16:00\n")
        sheet = os.path.join(d, "sheet.json")
        with open(sheet, "w", encoding="utf-8") as f:
            json.dump({"headers": MORNING_HEADERS, "rows": world["morning"] + (morning_extra or [])}, f, ensure_ascii=False)
        args = [sys.executable, "-I", REVIEW, "--sheet", sheet, "--data", data, "--now", now]
        if trades is not None:
            tp = os.path.join(d, "trades.json")
            with open(tp, "w", encoding="utf-8") as f:
                json.dump({"headers": trade_headers or TRADE_HEADERS, "rows": trades}, f, ensure_ascii=False)
            args += ["--trades", tp]
        if positions is not None:
            pp = os.path.join(d, "positions.json")
            with open(pp, "w", encoding="utf-8") as f:
                json.dump({"headers": POS_HEADERS, "rows": positions}, f, ensure_ascii=False)
            args += ["--positions", pp]
        for x in excludes:
            args += ["--exclude-comment", x]
        if date:
            args += ["--date", date]
        out = {k: os.path.join(d, f"o.{k}") for k in ("rows", "md", "push", "json")}
        args += ["--out-rows", out["rows"], "--out-md", out["md"], "--out-push", out["push"], "--out-json", out["json"]]
        p = subprocess.run(args, capture_output=True, text=True)
        res = {"code": p.returncode, "stderr": p.stderr}
        if p.returncode == 0:
            for k in ("rows", "json"):
                with open(out[k], encoding="utf-8") as f:
                    res[k] = json.load(f)
            for k in ("md", "push"):
                with open(out[k], encoding="utf-8") as f:
                    res[k] = f.read().strip()
        return res


def rowmap(res):
    H = res["rows"]["headers"]
    return {r[H.index("ペア")]: dict(zip(H, r)) for r in res["rows"]["rows"]}


TUE = dt.date(2026, 12, 8)            # 冬時間。NYクローズ＝12/9 07:00（日本時間）
NOW = "2026-12-09T09:53:00+09:00"
EARLY = trade("A1", "100", "2026/12/07 08:00", "2026/12/07 10:00", "EURGBP", "売り", 0.01, 3.0)   # 読み込み範囲の確認用


class ReviewMarketTest(unittest.TestCase):
    def test_normal_day(self):
        r = run_review(build(TUE), NOW, trades=[EARLY])
        self.assertEqual(r["code"], 0, r["stderr"])
        self.assertEqual(r["rows"]["headers"][0], "対象日")
        self.assertEqual(len(r["rows"]["headers"]), 37)
        self.assertEqual(len(r["rows"]["rows"]), 9)
        u = rowmap(r)["USDJPY"]
        self.assertEqual(u["対象日"], "2026-12-08")
        self.assertEqual(u["曜日"], "火")
        self.assertEqual(u["NYクローズ（日本時間）"], "2026-12-09 07:00")
        self.assertEqual(u["NYクローズの終値"], 150.3)
        self.assertEqual(u["朝→NYクローズ（pips）"], 30.0)
        self.assertEqual(u["日足の向きどおりか"], "○")
        self.assertEqual(u["朝の後の高値まで（pips）"], 40.0)   # 朝の記録を含む足（P+44）と朝より前（P+45）は入れない
        self.assertEqual(u["朝の後の安値まで（pips）"], 10.0)
        self.assertEqual((u["その日の高値"], u["その日の安値"]), (150.45, 149.8))
        self.assertEqual(u["前日高安との位置（NYクローズ時点）"], "高値を上抜け")
        self.assertEqual(u["値幅÷ADR20（%）"], 130)
        self.assertEqual((u["朝の後にR1に届いたか"], u["朝の後にS1に届いたか"]), ("はい", "いいえ"))
        self.assertEqual(u["週σの位置（NYクローズ）"], 0.3)
        self.assertEqual(u["朝の向きのそろい"], "上（3つ）")
        self.assertEqual(u["版"], "1.01")
        self.assertEqual(rowmap(r)["EURUSD"]["日足の向きどおりか"], "×")       # 日足が下で +30
        self.assertEqual(rowmap(r)["EURUSD"]["朝の向きのそろい"], "下（3つ）")
        self.assertIn("前日 12/8（火）の答え合わせ：日足の向きどおり 7・逆 1・日足が横 1／本人の取引なし", r["push"])

    def test_daily_flat_and_flat_move(self):
        r = run_review(build(TUE, overrides={"USDCHF": {"close_pips": 3.0}}), NOW, trades=[EARLY])
        m = rowmap(r)
        self.assertEqual(m["GBPUSD"]["日足の向きどおりか"], "—")          # 日足が横
        self.assertEqual(m["GBPUSD"]["朝の向きのそろい"], "そろわず")
        self.assertEqual(m["USDCHF"]["日足の向きどおりか"], "ほぼ横ばい")   # |3| < ADR20 50 の10%
        self.assertIn("ほぼ横ばい 1", r["push"])

    def test_view_judgement(self):
        w = build(TUE, overrides={"USDJPY": {"view": "買い目線"}, "EURUSD": {"view": "売り目線"}, "AUDUSD": {"view": "様子見"}})
        m = rowmap(run_review(w, NOW, trades=[EARLY]))
        self.assertEqual((m["USDJPY"]["本人の見立て"], m["USDJPY"]["見立てどおりか"]), ("買い目線", "○"))
        self.assertEqual(m["EURUSD"]["見立てどおりか"], "×")
        self.assertEqual(m["AUDUSD"]["見立てどおりか"], "")

    def test_daily_row_missing_uses_h1(self):
        r = run_review(build(TUE, daily_row=False), NOW, trades=[EARLY])
        u = rowmap(r)["USDJPY"]
        self.assertEqual((u["NYクローズの終値"], u["その日の高値"], u["その日の安値"]), (150.3, 150.45, 149.8))
        self.assertIn("日足のファイルに対象日の行が無いため1時間足から作成", r["md"])
        self.assertIn("日足のファイルに対象日の行が無いため1時間足から作成", r["push"])

    def test_before_ny_close(self):
        r = run_review(build(TUE), "2026-12-09T06:30:00+09:00", trades=[EARLY])
        self.assertEqual(r["rows"]["rows"], [])
        self.assertEqual(r["json"]["status"], "before_close")
        self.assertEqual(r["push"], "前日 12/8（火）の答え合わせ：NYクローズ前のため未作成")

    def test_summer_time(self):
        d = dt.date(2026, 7, 14)
        r = run_review(build(d), "2026-07-15T09:53:00+09:00", trades=[trade("A1", "1", "2026/07/13 08:00", "2026/07/13 10:00", "EURGBP", "売り", 0.01, 1)])
        u = rowmap(r)["USDJPY"]
        self.assertEqual(u["NYクローズ（日本時間）"], "2026-07-15 06:00")
        self.assertEqual(u["朝→NYクローズ（pips）"], 30.0)
        self.assertEqual(u["朝の後の高値まで（pips）"], 40.0)

    def test_monday_morning_targets_friday(self):
        fri = dt.date(2026, 12, 11)
        r = run_review(build(fri), "2026-12-14T09:53:00+09:00", trades=[EARLY])
        self.assertEqual(r["json"]["target_date"], "2026-12-11")
        self.assertEqual(rowmap(r)["USDJPY"]["NYクローズ（日本時間）"], "2026-12-12 07:00")
        self.assertTrue(r["push"].startswith("前日 12/11（金）の答え合わせ"))

    def test_two_record_times_uses_newest(self):
        w = build(TUE)
        old = copy.deepcopy(w["morning"])
        for row in old:
            row[1] = "2026-12-08 09:10 JST"
            row[4] = fmt(BASE[row[3]] + 100 * pip(row[3]), row[3])
        r = run_review(w, NOW, trades=[EARLY], morning_extra=old)
        self.assertEqual(rowmap(r)["USDJPY"]["朝の記録日時"], "2026-12-08 09:54 JST")
        self.assertEqual(rowmap(r)["USDJPY"]["朝→NYクローズ（pips）"], 30.0)

    def test_blank_sigma_and_no_target(self):
        w = build(TUE)
        for row in w["morning"]:
            row[14] = row[15] = ""
        self.assertEqual(rowmap(run_review(w, NOW, trades=[EARLY]))["USDJPY"]["週σの位置（NYクローズ）"], "")
        r = run_review({"morning": [], "h1": {}, "daily": {}}, NOW)
        self.assertEqual(r["code"], 0, r["stderr"])
        self.assertEqual(r["json"]["status"], "no_target")
        self.assertEqual(r["rows"]["rows"], [])


class ReviewTradesTest(unittest.TestCase):
    TRADES = [
        EARLY,
        # USDJPY（日足 上）：買い 11:00。2口座目は60秒後・損切り利確なし → 1本、残すのは損切りのある方（+10.0）
        trade("A1", "201", "2026/12/08 11:00", "2026/12/08 13:00", "USDJPY", "買い", 0.05, 10.0, sl="149.5", tp="150.2", reason="利確"),
        trade("A2", "301", "2026/12/08 11:01", "2026/12/08 13:00", "USDJPY", "買い", 0.1, 12.0),
        # USDJPY：朝の記録より前（08:30）
        trade("A1", "202", "2026/12/08 08:30", "2026/12/08 09:20", "USDJPY", "売り", 0.05, -3.0),
        # EURUSD（日足 下）：買い 14:00 を2回に分けて決済 → 1本、pips はロットで重みを付けた平均 −15.0
        trade("A1", "203", "2026/12/08 14:00", "2026/12/08 15:00", "EURUSD", "買い", 0.02, -20.0, sl="1.0980", reason="損切り"),
        trade("A1", "203", "2026/12/08 14:00", "2026/12/08 16:00", "EURUSD", "買い", 0.01, -5.0, sl="1.0980", reason="損切り"),
        # GBPUSD（日足 横）：売り 16:00
        trade("A1", "204", "2026/12/08 16:00", "2026/12/08 17:00", "GBPUSD", "売り", 0.03, 8.0, kind="スイング"),
        # 除外のコメント
        trade("A2", "302", "2026/12/08 18:00", "2026/12/08 19:00", "USDJPY", "買い", 0.1, 50.0, comment="XCOPY-1"),
        # NYクローズの後に建てた（窓の外）
        trade("A1", "205", "2026/12/09 08:00", "2026/12/09 09:00", "USDJPY", "買い", 0.05, 7.0),
    ]
    POSITIONS = [
        ["A1", "401", "本人の手動", "○", "EURJPY", "売り", "0.05", "2026/12/09 3:00", "150.2", "", "150.5", "149.8", ""],
        ["A2", "402", "別のトレーダーのコピー（対象外）", "×", "EURJPY", "売り", "0.1", "2026/12/08 21:00", "150.1", "XCOPY", "", "", ""],
        ["A1", "403", "本人の手動", "○", "USDCHF", "買い", "0.05", "2026/12/08 22:00", "1.1", "", "", "", "2026/12/09 1:00"],   # 決済済み
    ]

    def test_counts(self):
        r = run_review(build(TUE), NOW, trades=self.TRADES, positions=self.POSITIONS, excludes=["XCOPY"])
        self.assertEqual(r["code"], 0, r["stderr"])
        m = rowmap(r)
        u, e, g, j = m["USDJPY"], m["EURUSD"], m["GBPUSD"], m["EURJPY"]
        self.assertEqual((u["本人の取引 同じ向き（本数）"], u["本人の取引 同じ向き（pips）"]), (1, 10.0))
        self.assertEqual((u["本人の取引 逆向き（本数）"], u["本人の取引 逆向き（pips）"]), (0, ""))
        self.assertEqual(u["朝の記録より前に建てた取引（本数）"], 1)
        self.assertIn("08:30 売り デイ 逆 −3.0（朝より前）", u["取引の明細"])
        self.assertIn("11:00 買い デイ 同 +10.0（利確）（2口座）", u["取引の明細"])
        self.assertNotIn("+50.0", u["取引の明細"])                    # 除外のコメント
        self.assertNotIn("+7.0", u["取引の明細"])                     # NYクローズの後
        self.assertEqual((e["本人の取引 逆向き（本数）"], e["本人の取引 逆向き（pips）"]), (1, -15.0))
        self.assertIn("14:00 買い デイ 逆 −15.0（損切り）", e["取引の明細"])
        self.assertEqual((g["本人の取引 日足が横（本数）"], g["本人の取引 日足が横（pips）"]), (1, 8.0))
        self.assertIn("16:00 売り スイング 横 +8.0", g["取引の明細"])
        self.assertEqual(j["未決済（本数）"], 1)
        self.assertIn("12/9 03:00 売り 逆 未決済", j["取引の明細"])
        self.assertEqual(m["USDCHF"]["未決済（本数）"], 0)
        self.assertIn("本人の取引 同じ向き 1本 +10.0p・逆向き 1本 −15.0p・日足が横 1本 +8.0p（未決済 1本・朝より前 1本）", r["push"])
        s = r["json"]["summary"]
        self.assertEqual((s["same"]["count"], s["opp"]["pips"], s["open"], s["pre"]), (1, -15.0, 1, 1))

    def test_no_secret_columns(self):
        r = run_review(build(TUE), NOW, trades=self.TRADES, positions=self.POSITIONS, excludes=["XCOPY"])
        text = json.dumps(r["rows"], ensure_ascii=False) + r["md"] + r["push"]
        for word in ("A1", "A2", "0.05", "ロット", "円"):
            self.assertNotIn(word, text)

    def test_without_exclude_counts_copy(self):
        r = run_review(build(TUE), NOW, trades=self.TRADES)
        self.assertEqual(rowmap(r)["USDJPY"]["本人の取引 同じ向き（本数）"], 2)   # 除外しなければ 18:00 も数える

    def test_trade_range_too_short(self):
        late = [t for t in self.TRADES if t is not EARLY]
        r = run_review(build(TUE), NOW, trades=late)
        u = rowmap(r)["USDJPY"]
        self.assertEqual(u["本人の取引 同じ向き（本数）"], "")
        self.assertEqual(u["取引の明細"], "")
        self.assertIn("取引一覧の読み込み範囲が足りない", r["push"])
        self.assertIn("取引一覧の読み込み範囲が足りない", r["md"])
        self.assertEqual(u["朝→NYクローズ（pips）"], 30.0)                      # 相場の列は出す

    def test_no_trades_file(self):
        r = run_review(build(TUE), NOW)
        self.assertEqual(rowmap(r)["USDJPY"]["本人の取引 同じ向き（本数）"], "")
        self.assertIn("本人の取引は取得できない", r["push"])


class ReportReviewTest(unittest.TestCase):
    """報告ページ（report.py --review）"""

    def run_report(self, review_rows, now="2026-12-09 09:58"):
        with tempfile.TemporaryDirectory() as d:
            ms = os.path.join(d, "m.json")
            w = build(dt.date(2026, 12, 9))
            hd = ["日付", "記録日時", "曜日", "ペア", "現在値"]
            with open(ms, "w", encoding="utf-8") as f:
                json.dump({"headers": hd, "rows": [r[:5] for r in w["morning"]]}, f, ensure_ascii=False)
            args = [sys.executable, "-I", REPORT, "--rows", ms, "--out", os.path.join(d, "i.html"),
                    "--out-status", os.path.join(d, "s.json"), "--now", now]
            if review_rows is not None:
                rv = os.path.join(d, "rv.json")
                with open(rv, "w", encoding="utf-8") as f:
                    json.dump(review_rows, f, ensure_ascii=False)
                args += ["--review", rv]
            p = subprocess.run(args, capture_output=True, text=True)
            self.assertEqual(p.returncode, 0, p.stderr)
            with open(os.path.join(d, "s.json"), encoding="utf-8") as f:
                st = json.load(f)
            with open(os.path.join(d, "i.html"), encoding="utf-8") as f:
                page = f.read()
            return st, page

    def review_sheet(self):
        r = run_review(build(TUE), NOW, trades=ReviewTradesTest.TRADES, positions=ReviewTradesTest.POSITIONS, excludes=["XCOPY"])
        to_s = lambda v: "" if v is None else (str(v)[:-2] if isinstance(v, float) and str(v).endswith(".0") else str(v))
        return {"headers": r["rows"]["headers"], "rows": [[to_s(x) for x in row] for row in r["rows"]["rows"]]}

    def test_section_and_totals(self):
        st, page = self.run_report(self.review_sheet())
        self.assertEqual((st["review"], st["review_date"]), ("ok", "2026-12-08"))
        data = json.loads(page.split('id="mb-data">', 1)[1].split("</script>", 1)[0])
        t = data["review"]["totals"]
        self.assertEqual(t["本人の取引 同じ向き（本数）"], {"count": 1, "pips": 10.0})
        self.assertEqual(t["本人の取引 逆向き（本数）"], {"count": 1, "pips": -15.0})
        self.assertEqual(t["未決済（本数）"]["count"], 1)
        self.assertEqual(len(data["review"]["rows"]), 9)

    def test_key_changes_with_review(self):
        rs = self.review_sheet()
        st1, _ = self.run_report(rs)
        rs2 = copy.deepcopy(rs)
        rs2["rows"][0][rs2["headers"].index("朝→NYクローズ（pips）")] = "31"
        st2, _ = self.run_report(rs2)
        st0, _ = self.run_report(None)
        self.assertNotEqual(st1["report_key"], st2["report_key"])
        self.assertNotEqual(st1["report_key"], st0["report_key"])
        self.assertEqual(st0["review"], "")

    def test_no_review_for_previous_day(self):
        st, page = self.run_report(self.review_sheet(), now="2026-12-10 09:58")   # 前の営業日は 12/9 → 行なし
        self.assertEqual(st["review"], "none")
        st, page = self.run_report({"headers": ["対象日", "ペア"], "rows": []})
        self.assertEqual(st["review"], "none")



class ReportReviewDateTest(unittest.TestCase):
    """答え合わせの節の対象日（v1.03）：NYクローズを過ぎた、いちばん新しい平日"""

    def page(self, morning_date, review_date, now):
        r = run_review(build(TUE), NOW, trades=ReviewTradesTest.TRADES, positions=ReviewTradesTest.POSITIONS, excludes=["XCOPY"])
        to_s = lambda v: "" if v is None else str(v)
        rv = {"headers": r["rows"]["headers"], "rows": [[to_s(x) for x in row] for row in r["rows"]["rows"]]}
        for row in rv["rows"]:
            row[0] = review_date
        with tempfile.TemporaryDirectory() as d:
            w = build(morning_date)
            ms, rp = os.path.join(d, "m.json"), os.path.join(d, "rv.json")
            with open(ms, "w", encoding="utf-8") as f:
                json.dump({"headers": ["日付", "記録日時", "曜日", "ペア", "現在値"], "rows": [x[:5] for x in w["morning"]]}, f, ensure_ascii=False)
            with open(rp, "w", encoding="utf-8") as f:
                json.dump(rv, f, ensure_ascii=False)
            p = subprocess.run([sys.executable, "-I", REPORT, "--rows", ms, "--review", rp, "--now", now,
                                "--out", os.path.join(d, "i.html"), "--out-status", os.path.join(d, "s.json")],
                               capture_output=True, text=True)
            self.assertEqual(p.returncode, 0, p.stderr)
            with open(os.path.join(d, "s.json"), encoding="utf-8") as f:
                return json.load(f)

    def test_saturday_shows_friday(self):
        st = self.page(dt.date(2026, 12, 11), "2026-12-11", "2026-12-12 08:45")    # 土曜 8:45（金曜の NYクローズ 7:00 の後）
        self.assertEqual((st["status"], st["review"], st["review_date"]), ("ok", "ok", "2026-12-11"))

    def test_saturday_before_close_is_thursday(self):
        st = self.page(dt.date(2026, 12, 11), "2026-12-11", "2026-12-12 06:30")    # 土曜 6:30（NYクローズ前）
        self.assertEqual((st["review"], st["review_date"]), ("none", "2026-12-10"))

    def test_sunday_and_monday_show_friday(self):
        st = self.page(dt.date(2026, 12, 11), "2026-12-11", "2026-12-13 12:00")
        self.assertEqual((st["status"], st["review_date"]), ("ok", "2026-12-11"))
        st = self.page(dt.date(2026, 12, 14), "2026-12-11", "2026-12-14 09:58")
        self.assertEqual((st["status"], st["review"], st["review_date"]), ("ok", "ok", "2026-12-11"))

    def test_weekday_morning_is_previous_day(self):
        st = self.page(dt.date(2026, 12, 9), "2026-12-08", "2026-12-09 09:58")
        self.assertEqual((st["review"], st["review_date"]), ("ok", "2026-12-08"))

    def test_summer_saturday(self):
        st = self.page(dt.date(2026, 7, 17), "2026-07-17", "2026-07-18 06:30")     # 夏時間：NYクローズは土曜 6:00
        self.assertEqual((st["review"], st["review_date"]), ("ok", "2026-07-17"))



class ReviewPlSignTest(unittest.TestCase):
    """損益の向き（v1.01）：窓の中の取引の「合計損益」を口座を分けずに足した向きだけを出す。金額は出さない"""
    H = TRADE_HEADERS + ["合計損益"]

    def t(self, acct, pos, opened, closed, sym, side, lots, pips_, pl, sl="", comment=""):
        return trade(acct, pos, opened, closed, sym, side, lots, pips_, sl=sl, comment=comment) + [pl]

    def early(self):
        return EARLY + ["300"]

    def run_(self, trades, **k):
        return run_review(build(TUE), NOW, trades=[self.early()] + trades, trade_headers=self.H, **k)

    def test_pips_minus_but_pl_plus(self):
        # pips の合計はマイナスでも、ロットの大きい取引が勝っていれば損益はプラス（12/4 と同じ形）
        r = self.run_([
            self.t("A1", "501", "2026/12/08 11:00", "2026/12/08 12:00", "USDJPY", "買い", 0.05, 10.0, "1,000", sl="149.5"),
            self.t("A2", "601", "2026/12/08 11:01", "2026/12/08 12:00", "USDJPY", "買い", 0.1, 12.0, "2,000"),
            self.t("A1", "502", "2026/12/08 14:00", "2026/12/08 15:00", "EURUSD", "売り", 0.03, -30.0, "\u22121,128", sl="1.105"),
        ])
        self.assertEqual(r["code"], 0, r["stderr"])
        s = r["json"]["summary"]
        self.assertEqual((s["same"]["count"], s["same"]["pips"]), (2, -20.0))
        self.assertEqual(s["pl_sign"], "プラス")
        text = json.dumps(r["json"], ensure_ascii=False) + json.dumps(r["rows"], ensure_ascii=False) + r["md"] + r["push"]
        for amount in ("1,000", "2,000", "1,128", "1872", "1,872", "300"):
            self.assertNotIn(amount, text)

    def test_minus_and_exclusions(self):
        r = self.run_([
            self.t("A1", "501", "2026/12/08 11:00", "2026/12/08 12:00", "USDJPY", "買い", 0.05, 10.0, "500"),
            self.t("A1", "502", "2026/12/08 14:00", "2026/12/08 15:00", "EURUSD", "買い", 0.05, -20.0, "-900"),
            self.t("A2", "602", "2026/12/08 15:00", "2026/12/08 16:00", "USDJPY", "買い", 0.1, 30.0, "9,999", comment="XCOPY"),   # 除外
            self.t("A1", "503", "2026/12/08 08:30", "2026/12/08 09:00", "USDJPY", "買い", 0.05, 30.0, "9,999"),                    # 朝より前
            self.t("A1", "504", "2026/12/09 08:00", "2026/12/09 09:00", "USDJPY", "買い", 0.05, 30.0, "9,999"),                    # NYクローズの後
        ], excludes=["XCOPY"])
        self.assertEqual(r["json"]["summary"]["pl_sign"], "マイナス")

    def test_none_when_no_trades_or_unreadable(self):
        r = self.run_([])
        self.assertIsNone(r["json"]["summary"]["pl_sign"])
        r = self.run_([self.t("A1", "501", "2026/12/08 11:00", "2026/12/08 12:00", "USDJPY", "買い", 0.05, 10.0, "")])
        self.assertIsNone(r["json"]["summary"]["pl_sign"])
        self.assertIn("損益の向きは出していない", r["md"])
        r = run_review(build(TUE), NOW, trades=ReviewTradesTest.TRADES, excludes=["XCOPY"])    # 合計損益の列なし
        self.assertIsNone(r["json"]["summary"]["pl_sign"])


if __name__ == "__main__":
    unittest.main()
