"use strict";

/**
 * 10年の実質金利（realyield/）の試験。外部へは接続しない。
 * 実データは fixtures/real-archive-2026-head.csv（米財務省の 2026年のファイルの先頭。2026-12-07 に取得）だけで、
 * それ以外の値は試験のために作ったもの（実データではない）。
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { parseRealYieldCsv, ParseError } = require("../lib/parse");
const { run, stable, needsFetch, targetOf } = require("../run-daily");
const cfg = require("../config");
const ratesCal = require("../../rates/lib/calendar");
const { addDays } = require("../../mtf/lib/ny-time");

const FIX = (f) => fs.readFileSync(path.join(__dirname, "fixtures", f), "utf8");
const jst = (s) => Date.parse(`${s.replace(" ", "T")}:00+09:00`);
const HEAD = 'Date,"5 YR","7 YR","10 YR","20 YR","30 YR"';

// ---------- 読み取り ----------
test("実データ（2026年のファイルの先頭）：10 YR を古い順に読む。値は %", () => {
  const rows = parseRealYieldCsv(FIX("real-archive-2026-head.csv"));
  assert.deepEqual(rows, [
    { date: "2026-11-30", value: 2.78 }, { date: "2026-12-01", value: 2.88 }, { date: "2026-12-02", value: 2.91 },
    { date: "2026-12-03", value: 2.95 }, { date: "2026-12-04", value: 2.9 },
  ]);
});

test("名目の金利のファイル（列名が 10 Yr）は取り違えとして失敗する。列名が無い・空・見出しだけ", () => {
  const nominal = fs.readFileSync(path.join(__dirname, "..", "..", "rates", "test", "fixtures", "ust-archive-2026-head.csv"), "utf8");
  assert.throws(() => parseRealYieldCsv(nominal), (e) => e instanceof ParseError && /列名に Date・10 YR がありません/.test(e.message));
  assert.throws(() => parseRealYieldCsv("Date,\"5 YR\"\n12/04/2026,2.73\n"), /列名/);
  assert.throws(() => parseRealYieldCsv(""), /中身が空です/);
  assert.deepEqual(parseRealYieldCsv("", { allowEmpty: true }), []);
  assert.throws(() => parseRealYieldCsv(`${HEAD}\n`), /データ行がありません/);
  assert.deepEqual(parseRealYieldCsv(`${HEAD}\n`, { allowEmpty: true }), []);
  assert.throws(() => parseRealYieldCsv("<html>404</html>", { allowEmpty: true }), /列名/);
});

test("空欄・N/A は null。日付の形・存在しない日付・重複・読めない値・範囲の外は失敗（行番号つき）", () => {
  assert.deepEqual(parseRealYieldCsv(`${HEAD}\n12/04/2026,2.73,2.81,,3.13,3.26\n12/03/2026,2.77,2.85,N/A,3.17,3.30\n`),
    [{ date: "2026-12-03", value: null }, { date: "2026-12-04", value: null }]);
  assert.deepEqual(parseRealYieldCsv(`${HEAD}\n01/04/2021,-1.10,-0.98,-1.05,-0.62,-0.33\n`), [{ date: "2021-01-04", value: -1.05 }]);
  assert.throws(() => parseRealYieldCsv(`${HEAD}\n2026-12-04,2.73,2.81,2.90,3.13,3.26\n`), /2行目の日付の形式/);
  assert.throws(() => parseRealYieldCsv(`${HEAD}\n02/30/2026,2.73,2.81,2.90,3.13,3.26\n`), /2行目の日付の形式/);
  assert.throws(() => parseRealYieldCsv(`${HEAD}\n12/04/2026,2.73,2.81,2.90,3.13,3.26\n12/04/2026,2.73,2.81,2.91,3.13,3.26\n`), /3行目: 2026-12-04 の行が重複/);
  assert.throws(() => parseRealYieldCsv(`${HEAD}\n12/04/2026,2.73,2.81,abc,3.13,3.26\n`), /2行目（2026-12-04）の 10 YR の値が読めません/);
  assert.throws(() => parseRealYieldCsv(`${HEAD}\n12/04/2026,2.73,2.81,290,3.13,3.26\n`), /想定の範囲/);
});

// ---------- 取得（試験用の米財務省） ----------
// from〜to（両端含む）の米国債市場の開いている日に、決まった式で 10 YR の値（小数2桁）を割り当てる
function synthetic(from, to) {
  const rows = [];
  let i = 0;
  for (let d = from; d <= to; d = addDays(d, 1)) {
    if (ratesCal.usClosure(d) !== "open") continue;
    rows.push({ date: d, value: Math.round((2 + 0.6 * Math.sin(i / 13) + 0.1 * Math.sin(i / 2.7)) * 100) / 100 });
    i++;
  }
  return rows;
}
function toCsv(rows, year) {
  const pick = rows.filter((r) => r.date.startsWith(String(year)));
  if (!pick.length) return null;
  const mmdd = (d) => `${d.slice(5, 7)}/${d.slice(8, 10)}/${d.slice(0, 4)}`;
  return [HEAD, ...[...pick].reverse().map((r) => `${mmdd(r.date)},1.00,1.50,${r.value === null ? "" : r.value.toFixed(2)},2.50,2.80`)].join("\n") + "\n";
}
// to＝最新の日付。fail に URL の断片 → HTTPステータス。extra＝そのまま足す行（未来の日付・空欄の試験用）
// emptyYears＝本文が空の HTTP 200 を返す年。ファイルには Last-Modified（LM）を付ける
const LM = "Mon, 07 Dec 2026 23:10:00 GMT";
function server({ to = "2026-12-04", from = "2025-01-02", fail = {}, extra = [], emptyYears = [] } = {}) {
  const calls = [];
  const rows = [...synthetic(from, to), ...extra];
  const fetchImpl = async (url) => {
    calls.push(url);
    for (const [frag, st] of Object.entries(fail)) if (url.includes(frag)) return new Response("x", { status: st });
    const m = /\/daily-treasury-rate-archives\/par-real-yield-curve-rates-(\d{4})\.csv$/.exec(url);
    if (m) {
      if (emptyYears.includes(Number(m[1]))) return new Response("", { status: 200 });
      const body = toCsv(rows, m[1]);
      return body === null ? new Response("<html>404 Page not found</html>", { status: 404 }) : new Response(body, { status: 200, headers: { "last-modified": LM } });
    }
    return new Response("not found", { status: 404 });
  };
  return { fetchImpl, calls, rows, n: (frag) => calls.filter((u) => u.includes(frag)).length };
}
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "realyield-"));
const read = (dir) => JSON.parse(fs.readFileSync(path.join(dir, "real-yield.json"), "utf8"));
const go = (dir, srv, now, argv = [], logs = []) =>
  run({ argv, nowMs: jst(now), fetchImpl: srv.fetchImpl, sleep: async () => {}, dataDir: dir, log: (m) => logs.push(m), env: {} });

test("取得：最新の値と、値のある直近60日の履歴。今年のファイルだけで足りれば前の年は取らない。FRED は使わない", async () => {
  const dir = tmp(), srv = server(), logs = [];
  assert.equal(await go(dir, srv, "2026-12-07 10:00", [], logs), 0);
  const d = read(dir), r = d.real_10y;
  const want = srv.rows.filter((x) => x.date <= "2026-12-04");
  assert.equal(r.date, "2026-12-04");
  assert.equal(r.value, want.at(-1).value);
  assert.equal(r.unit, "%");
  assert.equal(r.column, "10 YR");
  assert.equal(r.source_url, cfg.csvUrl(2026));
  assert.equal(r.last_modified, LM);
  assert.equal(r.history.length, 60);
  assert.deepEqual(r.history, want.slice(-60));
  assert.equal(d.attempts_for, "us:2026-12-04");
  assert.equal(d.attempts, 1);
  assert.deepEqual(d.generation.warnings, []);
  assert.equal(d.generation.status, "ok");
  assert.match(d.citations.us, /米財務省 Daily Treasury Par Real Yield Curve Rates/);
  assert.equal(srv.n("rates-2026.csv"), 1);
  assert.equal(srv.n("rates-2025.csv"), 0);
  assert.ok(srv.calls.every((u) => !/stlouisfed|fred/i.test(u)), "FRED・ALFRED は使わない");
  assert.ok(srv.calls.every((u) => u.includes("/par-real-yield-curve-rates-")), "名目の金利のファイルは取らない");
});

test("--if-stale：最新なら外部へ接続しない。米東部18:30を過ぎて新しい日を待つようになったら取りに行く", async () => {
  const dir = tmp();
  await go(dir, server(), "2026-12-07 10:00");
  const s1 = server({ to: "2026-12-07" }), logs = [];
  // 12/8（火）8:20 JST ＝ 米東部 12/7 18:20：まだ 12/4 を待っている
  assert.equal(await go(dir, s1, "2026-12-08 08:20", ["--if-stale"], logs), 0);
  assert.equal(s1.calls.length, 0);
  assert.match(logs.join("\n"), /既に最新（米国 2026-12-04 まで）のためスキップ/);
  // 8:31 JST ＝ 米東部 18:31：12/7 を待つ
  assert.equal(await go(dir, s1, "2026-12-08 08:31", ["--if-stale"]), 0);
  assert.equal(s1.calls.length, 1);
  assert.equal(read(dir).real_10y.date, "2026-12-07");
  assert.equal(read(dir).attempts_for, "us:2026-12-07");
});

test("--if-stale：値がまだ出ていなければ、60分あけて、待っている日付ごとに3回まで。3回目で知らせ（赤にはしない）", async () => {
  const dir = tmp();
  await go(dir, server(), "2026-12-07 10:00");
  const srv = server(); // 12/7 の値はまだ無い
  const step = async (t, fetched) => {
    const before = srv.calls.length;
    assert.equal(await go(dir, srv, t, ["--if-stale"]), 0, t);
    assert.equal(srv.calls.length > before, fetched, t);
  };
  await step("2026-12-08 08:40", true);
  assert.equal(read(dir).attempts, 1);
  assert.deepEqual(read(dir).generation.warnings, []);
  await step("2026-12-08 09:30", false);  // 60分たっていない
  await step("2026-12-08 09:41", true);
  await step("2026-12-08 10:42", true);   // 3回目
  const d = read(dir);
  assert.equal(d.attempts, 3);
  assert.equal(d.generation.status, "warning");
  assert.match(d.generation.warnings.join("\n"), /待っている米国 2026-12-07 の値が、3回取りに行っても入っていません（最新は 2026-12-04）/);
  assert.doesNotMatch(d.generation.warnings.join("\n"), /休場/, "ふつうの営業日には休場の可能性を書かない");
  await step("2026-12-08 12:00", false);  // 上限
  await step("2026-12-08 20:00", false);
  // 上限の後は、前回の取得から12時間たつごとに1回だけ取り直す（4回目）
  await step("2026-12-08 22:43", true);
  assert.equal(read(dir).attempts, 4);
  assert.match(read(dir).generation.warnings.join("\n"), /4回取りに行っても入っていません/);
  await step("2026-12-08 23:50", false);
  // 翌日（米東部 12/8 18:30 を過ぎた）は、新しい日付の分として数え直す
  const next = server({ to: "2026-12-08" });
  assert.equal(await go(dir, next, "2026-12-09 08:40", ["--if-stale"]), 0);
  assert.equal(next.calls.length, 1);
  assert.equal(read(dir).real_10y.date, "2026-12-08");
  assert.equal(read(dir).attempts_for, "us:2026-12-08");
  assert.equal(read(dir).attempts, 1);
  assert.deepEqual(read(dir).generation.warnings, []);
});

test("取得の失敗：前回の値を残して last_error（終了コード1・::error）。次の --if-stale は60分後に取り直し、成功すれば消える", async () => {
  const dir = tmp();
  await go(dir, server(), "2026-12-07 10:00");
  const logs = [];
  assert.equal(await go(dir, server({ to: "2026-12-07", fail: { "daily-treasury-rate-archives/": 503 } }), "2026-12-08 08:40", ["--if-stale"], logs), 1);
  let d = read(dir);
  assert.equal(d.real_10y.date, "2026-12-04");
  assert.match(d.real_10y.last_error, /^10年の実質金利：HTTP 503/);
  assert.equal(d.real_10y.history.length, 60);
  assert.equal(d.generation.status, "warning");
  assert.ok(logs.some((l) => l.startsWith("::error title=10年の実質金利::")));
  const early = server({ to: "2026-12-07" });
  assert.equal(await go(dir, early, "2026-12-08 09:20", ["--if-stale"]), 0);
  assert.equal(early.calls.length, 0);
  const ok = server({ to: "2026-12-07" });
  assert.equal(await go(dir, ok, "2026-12-08 09:41", ["--if-stale"]), 0);
  d = read(dir);
  assert.equal(d.real_10y.date, "2026-12-07");
  assert.ok(!("last_error" in d.real_10y));
  assert.equal(d.attempts, 2);
  assert.equal(d.generation.status, "ok");
});

test("取得の失敗（前回の値が無い）：error だけ。status は error、終了コード1。再試行は 503 を1回だけ", async () => {
  const dir = tmp(), srv = server({ fail: { "rates-2026.csv": 503 } });
  assert.equal(await go(dir, srv, "2026-12-07 10:00"), 1);
  const d = read(dir);
  assert.deepEqual(Object.keys(d.real_10y), ["error"]);
  assert.equal(d.generation.status, "error");
  assert.equal(srv.n("rates-2026.csv"), 2, "503 の再試行は1回だけ");
});

test("ファイルの誤り：米東部の今日より先の日付・前回より古い日付は使わない（前回の値を残す）", async () => {
  const dir = tmp();
  // 12/7 10:00 JST ＝ 米東部 12/6（日）20:00。12/7 の行があればファイルの誤り
  assert.equal(await go(dir, server({ extra: [{ date: "2026-12-07", value: 2.5 }] }), "2026-12-07 10:00"), 1);
  assert.match(read(dir).real_10y.error, /最新日 2026-12-07 が、米東部の今日（2026-12-06）より先/);
  const dir2 = tmp();
  await go(dir2, server(), "2026-12-07 10:00");
  assert.equal(await go(dir2, server({ to: "2026-12-02" }), "2026-12-07 12:00"), 1);
  const r = read(dir2).real_10y;
  assert.equal(r.date, "2026-12-04");
  assert.match(r.last_error, /最新日 2026-12-02 が、前回の値の日付 2026-12-04 より古い/);
});

test("年初：今年の行が足りない間は前の年も取って60日をそろえる。今年のファイルが無い（404）のは1月で今年の行を得る前だけ許す", async () => {
  const dir = tmp(), srv = server({ to: "2027-01-05" }), logs = [];
  assert.equal(await go(dir, srv, "2027-01-06 10:00", [], logs), 0);
  const r = read(dir).real_10y;
  assert.equal(r.date, "2027-01-05");
  assert.equal(r.source_url, cfg.csvUrl(2027));
  assert.equal(r.history.length, 60);
  assert.ok(r.history[0].date < "2027-01-01");
  assert.deepEqual([2027, 2026, 2025].map((y) => srv.n(`rates-${y}.csv`)), [1, 1, 0]);
  // 日本時間 1/3（日）朝＝米東部 1/2（土）夜：2027年のファイルがまだ無い（404）→ 前の年で続ける
  const dir2 = tmp();
  await go(dir2, server({ to: "2026-12-31" }), "2027-01-01 10:00");
  const jan = server({ to: "2026-12-31" }), logs2 = [];
  assert.equal(await go(dir2, jan, "2027-01-03 10:00", [], logs2), 0);
  assert.equal(read(dir2).real_10y.date, "2026-12-31");
  assert.ok(!read(dir2).real_10y.last_error);
  assert.equal(read(dir2).real_10y.source_url, cfg.csvUrl(2026), "最新の値を取った年のファイル");
  assert.equal(read(dir2).real_10y.last_modified, LM, "最新の値を取った年のファイルの Last-Modified");
  assert.match(logs2.join("\n"), /財務省の2027年のファイルはまだありません/);
  // 今年の行を一度得た後の404は失敗
  const dir3 = tmp();
  await go(dir3, server({ to: "2027-01-05" }), "2027-01-06 10:00");
  assert.equal(await go(dir3, server({ to: "2027-01-05", fail: { "rates-2027.csv": 404 } }), "2027-01-07 10:00"), 1);
  assert.match(read(dir3).real_10y.last_error, /HTTP 404/);
  // 1月以外の404は失敗
  const dir4 = tmp();
  assert.equal(await go(dir4, server({ fail: { "rates-2026.csv": 404 } }), "2026-12-07 10:00"), 1);
  assert.match(read(dir4).real_10y.error, /HTTP 404/);
});

test("古い値：最新が7日より古ければ stale と警告（止めない）", async () => {
  const dir = tmp();
  assert.equal(await go(dir, server({ to: "2026-11-20" }), "2026-12-07 10:00"), 0);
  const d = read(dir);
  assert.equal(d.real_10y.stale, true);
  assert.match(d.generation.warnings.join("\n"), /最新の値が 2026-11-20 で、7日より古くなっています/);
});

test("待っている日付：休場（感謝祭）と週末は飛ばす。開くか決まらない日（聖金曜）は、行があれば開いていた日", () => {
  const doc = (dates) => ({ real_10y: { history: dates.map((date) => ({ date, value: 2 })) } });
  assert.equal(targetOf(doc([]), jst("2026-11-27 10:00")), "us:2026-11-25");  // 感謝祭 11/26 の翌朝
  assert.equal(targetOf(doc([]), jst("2026-12-07 10:00")), "us:2026-12-04");  // 月曜の朝は金曜
  assert.equal(targetOf(doc(["2027-03-26"]), jst("2027-03-27 10:00")), "us:2027-03-26");
  assert.equal(targetOf(doc([]), jst("2027-03-29 10:00")), "us:2027-03-25"); // 行が無いまま24時間を過ぎた
});

test("needsFetch：記録が無い・形が違う・時刻が読めないときは取る", () => {
  assert.equal(needsFetch(null, jst("2026-12-07 10:00")).fetch, true);
  assert.equal(needsFetch({ schema: "other" }, jst("2026-12-07 10:00")).fetch, true);
  assert.equal(needsFetch({ schema: "fxdaily-levels/real-yield/v1", fetched_at: "x" }, jst("2026-12-07 10:00")).fetch, true);
});

test("同じ内容なら書き換えない（作った時刻・run_url だけの違い）", () => {
  const a = { schema: "s", as_of: "1", real_10y: { date: "d" }, generation: { run_url: "u1" } };
  const b = { schema: "s", as_of: "2", real_10y: { date: "d" }, generation: { run_url: "u2" } };
  assert.equal(stable(a), stable(b));
  assert.notEqual(stable(a), stable({ ...b, real_10y: { date: "e" } }));
});

test("rates/・risk/ のデータファイルには書かない", async () => {
  const dir = tmp();
  await go(dir, server(), "2026-12-07 10:00");
  assert.deepEqual(fs.readdirSync(dir), ["real-yield.json"]);
});

// ---------- 点検（2026-12-07）の指摘で足した試験 ----------
test("最新の行の 10 YR が空欄なら、値のある1つ前の日を最新にする", async () => {
  const dir = tmp();
  // 12/8 10:00 JST ＝ 米東部 12/7 20:00。12/7 の行はあるが 10 YR が空欄
  assert.equal(await go(dir, server({ extra: [{ date: "2026-12-07", value: null }] }), "2026-12-08 10:00"), 0);
  const r = read(dir).real_10y;
  assert.equal(r.date, "2026-12-04");
  assert.equal(r.history.at(-1).date, "2026-12-04");
});

test("最新の日付のまま取得に失敗した（last_error）ときも、60分たてば --if-stale が取り直す", async () => {
  const dir = tmp();
  await go(dir, server(), "2026-12-07 10:00");
  assert.equal(await go(dir, server({ fail: { "rates-2026.csv": 503 } }), "2026-12-07 11:00"), 1);
  assert.equal(read(dir).real_10y.date, "2026-12-04");
  assert.ok(read(dir).real_10y.last_error);
  const s1 = server();
  assert.equal(await go(dir, s1, "2026-12-07 11:30", ["--if-stale"]), 0);
  assert.equal(s1.calls.length, 0);
  const s2 = server();
  assert.equal(await go(dir, s2, "2026-12-07 12:01", ["--if-stale"]), 0);
  assert.equal(s2.calls.length, 1);
  assert.ok(!("last_error" in read(dir).real_10y));
});

test("3回目で値が取れれば、知らせは出ない", async () => {
  const dir = tmp();
  await go(dir, server(), "2026-12-07 10:00");
  await go(dir, server(), "2026-12-08 08:40", ["--if-stale"]);
  await go(dir, server(), "2026-12-08 09:41", ["--if-stale"]);
  assert.equal(await go(dir, server({ to: "2026-12-07" }), "2026-12-08 10:42", ["--if-stale"]), 0);
  const d = read(dir);
  assert.equal(d.attempts, 3);
  assert.equal(d.real_10y.date, "2026-12-07");
  assert.deepEqual(d.generation.warnings, []);
});

test("1〜3月に前の年のファイルが取れないとき：今年の値があれば最新の値は出し、履歴が短い旨を知らせる。今年の値が無ければ失敗", async () => {
  const dir = tmp(), logs = [];
  assert.equal(await go(dir, server({ to: "2027-01-05", fail: { "rates-2026.csv": 404 } }), "2027-01-06 10:00", [], logs), 0);
  const d = read(dir);
  assert.equal(d.real_10y.date, "2027-01-05");
  assert.equal(d.real_10y.history.length, 2);
  assert.equal(d.generation.status, "warning");
  assert.match(d.generation.warnings.join("\n"), /前の年（2026年）のファイルを取得・解析できず、履歴は今年の2日分だけです/);
  // 今年の行がまだ無い（年初）ときに前の年も取れなければ、失敗（前回の値を残す）
  const dir2 = tmp();
  await go(dir2, server({ to: "2026-12-31" }), "2027-01-01 10:00");
  assert.equal(await go(dir2, server({ to: "2026-12-31", fail: { "rates-2026.csv": 503 } }), "2027-01-03 10:00"), 1);
  assert.equal(read(dir2).real_10y.date, "2026-12-31");
  assert.match(read(dir2).real_10y.last_error, /HTTP 503/);
});

test("本文が空の HTTP 200：1月で今年の行を得る前は前の年で続ける。1月以外は失敗", async () => {
  const dir = tmp();
  await go(dir, server({ to: "2026-12-31" }), "2027-01-01 10:00");
  assert.equal(await go(dir, server({ to: "2026-12-31", emptyYears: [2027] }), "2027-01-03 10:00"), 0);
  assert.equal(read(dir).real_10y.date, "2026-12-31");
  assert.ok(!read(dir).real_10y.last_error);
  const dir2 = tmp();
  assert.equal(await go(dir2, server({ emptyYears: [2026] }), "2026-12-07 10:00"), 1);
  assert.match(read(dir2).real_10y.error, /中身が空です/);
});

test("前回の値の日付が米東部の今日より先（誤り）なら、手動の実行で置き換えられる", async () => {
  const dir = tmp();
  await go(dir, server(), "2026-12-07 10:00");
  const doc = read(dir);
  doc.real_10y = { ...doc.real_10y, date: "2026-12-20" };
  fs.writeFileSync(path.join(dir, "real-yield.json"), JSON.stringify(doc));
  assert.equal(await go(dir, server(), "2026-12-07 11:00"), 0);
  assert.equal(read(dir).real_10y.date, "2026-12-04");
  assert.ok(!read(dir).real_10y.last_error);
});

test("境界：値は −10% と 10% ちょうどを外とする。古さは7日ちょうどまでは stale にしない", async () => {
  assert.throws(() => parseRealYieldCsv(`${HEAD}\n12/04/2026,1,1,10.00,1,1\n`), /想定の範囲/);
  assert.throws(() => parseRealYieldCsv(`${HEAD}\n12/04/2026,1,1,-10.00,1,1\n`), /想定の範囲/);
  assert.equal(parseRealYieldCsv(`${HEAD}\n12/04/2026,1,1,9.99,1,1\n`)[0].value, 9.99);
  assert.equal(parseRealYieldCsv(`${HEAD}\n12/04/2026,1,1,-9.99,1,1\n`)[0].value, -9.99);
  const dir = tmp();
  await go(dir, server({ to: "2026-11-30" }), "2026-12-07 10:00");
  assert.ok(!("stale" in read(dir).real_10y), "7日ちょうど");
  const dir2 = tmp();
  await go(dir2, server({ to: "2026-11-27" }), "2026-12-07 10:00");
  assert.equal(read(dir2).real_10y.stale, true);
});

test("開くか前もって決まらない日（聖金曜）の値が3回で入らないときは、休場だった可能性を知らせの文に書く", async () => {
  const dir = tmp();
  await go(dir, server({ to: "2027-03-25" }), "2027-03-26 10:00");
  for (const t of ["2027-03-27 08:40", "2027-03-27 09:41", "2027-03-27 10:42"]) await go(dir, server({ to: "2027-03-25" }), t, ["--if-stale"]);
  const d = read(dir);
  assert.equal(d.attempts_for, "us:2027-03-26");
  assert.equal(d.attempts, 3);
  assert.match(d.generation.warnings.join("\n"), /待っている米国 2027-03-26 の値が、3回取りに行っても入っていません（最新は 2027-03-25）。この日は米国債市場が開くか前もって決まらない日のため、休場だった可能性があります/);
  // 公表の時刻から24時間を過ぎると、前の営業日（3/25）を待つ扱いに戻り、取りに行かない
  const s = server({ to: "2027-03-25" });
  assert.equal(await go(dir, s, "2027-03-29 08:00", ["--if-stale"]), 0);
  assert.equal(s.calls.length, 0);
});

test("日本時間の日付で区切る代わりの経路：取りに行く理由の文に「米国 :…」を出さない", () => {
  const prev = { schema: "fxdaily-levels/real-yield/v1", fetched_at: "2026-12-06T10:00:00+09:00", attempts_for: "jst:2026-12-06", attempts: 1,
    real_10y: { date: "2026-12-04", value: 2.9, history: [] } };
  const orig = ratesCal.expectedUsLatest;
  ratesCal.expectedUsLatest = () => { throw new ratesCal.CalendarError("試験"); };
  try {
    const d = needsFetch(prev, jst("2026-12-07 10:00"));
    assert.equal(d.fetch, true);
    assert.equal(d.reason, "日本時間 2026-12-07 の分をまだ取っていません");
    assert.equal(needsFetch({ ...prev, attempts_for: "jst:2026-12-07" }, jst("2026-12-07 12:00")).fetch, false);
  } finally {
    ratesCal.expectedUsLatest = orig;
  }
});

test("今年の行がすべて空欄のときは、今年の値が無いのと同じ（前の年が取れなければ失敗）", async () => {
  const dir = tmp();
  const blank = [{ date: "2027-01-04", value: null }, { date: "2027-01-05", value: null }];
  assert.equal(await go(dir, server({ to: "2026-12-31", extra: blank, fail: { "rates-2026.csv": 503 } }), "2027-01-06 10:00"), 1);
  assert.match(read(dir).real_10y.error, /HTTP 503/);
});
