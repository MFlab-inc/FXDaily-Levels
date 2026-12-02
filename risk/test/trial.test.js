"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const T = require("../lib/trial");
const { run, trialNeedsRefresh, trialTarget, trialAttemptsSoFar, ratesVolRowsNeeded, ratesVolAlert, previousBondDay } = require("../run-daily");
const cfg = require("../config");
const H = require("./helpers");

const TEN = ["2 Yr", "5 Yr", "10 Yr", "30 Yr"];

test("米財務省のCSV（実データの切り出し）：4つの年限を bp の整数で、古い順に読む", () => {
  const text = fs.readFileSync(path.join(__dirname, "..", "..", "rates", "test", "fixtures", "ust-2026-tail.csv"), "utf8");
  const rows = T.parseParYieldCsv(text, TEN);
  assert.equal(rows[0].date, "2026-07-01");
  const last = rows[rows.length - 1];
  assert.equal(last.date, "2026-10-06");
  assert.deepEqual(last.bp, { "2 Yr": 479, "5 Yr": 503, "10 Yr": 527, "30 Yr": 564 });
  assert.throws(() => T.parseParYieldCsv('Date,"2 Yr"\n10/06/2026,4.79\n', TEN), /列名/);
  assert.deepEqual(T.parseParYieldCsv("", TEN, { allowEmpty: true }), []);
});

test("米財務省の新しい取得先（2026-12-01 の作り替え後の年ごとのファイル。実データの一部）：CSV・XMLとも4つの年限を読め、同じ日は同じ値", () => {
  const fx = (f) => fs.readFileSync(path.join(__dirname, "..", "..", "rates", "test", "fixtures", f), "utf8");
  const csv = T.parseParYieldCsv(fx("ust-archive-2026-head.csv"), TEN);
  const xml = T.parseParYieldXml(fx("ust-archive-2026-head.xml"), TEN);
  assert.deepEqual(csv.map((r) => r.date), ["2026-11-27", "2026-11-30", "2026-12-01"]);
  assert.deepEqual(xml.map((r) => r.date), ["2026-01-02", "2026-11-30", "2026-12-01"]);
  assert.deepEqual(csv.at(-1).bp, { "2 Yr": 484, "5 Yr": 489, "10 Yr": 506, "30 Yr": 541 });
  for (const d of ["2026-11-30", "2026-12-01"]) assert.deepEqual(xml.find((r) => r.date === d).bp, csv.find((r) => r.date === d).bp, d);
});

test("米財務省のXML：行が無い年（年初。本文が空、または entry の無いフィード）は allowEmpty のときだけ空。HTMLのエラーページや月の年限は例外", () => {
  assert.deepEqual(T.parseParYieldXml("", TEN, { allowEmpty: true }), []);
  assert.deepEqual(T.parseParYieldXml('<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"></feed>', TEN, { allowEmpty: true }), []);
  assert.throws(() => T.parseParYieldXml("", TEN), /entry がありません/);
  assert.throws(() => T.parseParYieldXml("<html>404</html>", TEN, { allowEmpty: true }), /entry がありません/);
  const one = H.toTreasuryXml(H.syntheticYields("2026-10-01", "2026-10-02"));
  assert.deepEqual(T.parseParYieldXml(one, TEN), T.parseParYieldCsv(H.toTreasuryCsv(H.syntheticYields("2026-10-01", "2026-10-02")), TEN));
  assert.throws(() => T.parseParYieldXml(one, ["3 Mo"]), /要素名が決められません/);
});

test("米財務省のXML：値の無い要素（空・m:null の自己終了タグ）は null。小数第3位の値・存在しない日付は例外", () => {
  const entry = (date, inner) => `<feed><entry><content><m:properties><d:NEW_DATE m:type="Edm.DateTime">${date}T00:00:00</d:NEW_DATE>${inner}</m:properties></content></entry></feed>`;
  const full = '<d:BC_2YEAR m:type="Edm.Double">4.84</d:BC_2YEAR><d:BC_5YEAR m:type="Edm.Double">4.89</d:BC_5YEAR><d:BC_10YEAR m:type="Edm.Double">5.06</d:BC_10YEAR>';
  assert.deepEqual(T.parseParYieldXml(entry("2026-12-01", full + '<d:BC_30YEAR m:type="Edm.Double" m:null="true" />'), TEN),
    [{ date: "2026-12-01", bp: { "2 Yr": 484, "5 Yr": 489, "10 Yr": 506, "30 Yr": null } }]);
  assert.deepEqual(T.parseParYieldXml(entry("2026-12-01", full + '<d:BC_30YEAR m:type="Edm.Double"></d:BC_30YEAR>'), TEN)[0].bp["30 Yr"], null);
  assert.throws(() => T.parseParYieldXml(entry("2026-12-01", full + '<d:BC_30YEAR m:type="Edm.Double">5.415</d:BC_30YEAR>'), TEN), /30 Yr の値が読めません/);
  assert.throws(() => T.parseParYieldXml(entry("2026-02-30", full + '<d:BC_30YEAR m:type="Edm.Double">5.41</d:BC_30YEAR>'), TEN), /NEW_DATE が読めません/);
});

test("httpGet：HTTP の失敗の例外に status を持たせる（404 は再試行しない。503 は再試行する）", async () => {
  const { httpGet } = require("../lib/http");
  let n = 0;
  const get = (st) => httpGet("https://example.test/x", {
    label: "t", fetchImpl: async () => { n++; return new Response("x", { status: st }); }, sleep: async () => {}, retries: 1,
  });
  await assert.rejects(get(404), (e) => e.status === 404 && /^HTTP 404 \(t\)$/.test(e.message));
  assert.equal(n, 1);
  n = 0;
  await assert.rejects(get(503), (e) => e.status === 503);
  assert.equal(n, 2);
});

test("実際の値動きの大きさ：年限ごとの1日の変化（bp）の二乗平均平方根を、4つの年限で平均する。素朴な計算と一致", () => {
  const rows = H.syntheticYields("2025-01-01", "2025-06-30");
  const lb = 20;
  const s = T.realizedVolSeries(rows, TEN, lb);
  assert.equal(s.length, rows.length - lb);
  for (const k of [0, 7, s.length - 1]) {
    const i = k + lb;
    let sum = 0;
    for (const t of TEN) {
      const d = [];
      for (let j = i - lb + 1; j <= i; j++) d.push(rows[j].bp[t] - rows[j - 1].bp[t]);
      sum += Math.sqrt(d.reduce((a, x) => a + x * x, 0) / lb);
    }
    assert.ok(Math.abs(s[k].value - sum / 4) < 1e-9, k);
    assert.equal(s[k].date, rows[i].date);
  }
});

test("実際の値動きの大きさ：1つの年限でも値が無い日は、その日ごと使わない（前後の日をつないで数える）", () => {
  const rows = H.syntheticYields("2025-01-01", "2025-03-31");
  const holed = rows.map((r, i) => (i === 30 ? { date: r.date, bp: { ...r.bp, "30 Yr": null } } : r));
  const a = T.realizedVolSeries(holed, TEN, 20);
  const b = T.realizedVolSeries(rows.filter((_, i) => i !== 30), TEN, 20);
  assert.deepEqual(a, b);
});

test("順位：最新と直近の履歴。値を載せるかを選べる", () => {
  const series = Array.from({ length: 300 }, (_, i) => ({ date: `d${String(i).padStart(3, "0")}`, value: (i * 37) % 101 }));
  const a = T.rankSnapshot(series, { window: 252, thresholdPct: 80, historyN: 5, keepValue: true });
  assert.equal(a.window_start, "d048");
  assert.equal(a.history.length, 5);
  assert.ok("value" in a && "value" in a.history[0]);
  assert.equal(a.rank_pct, H.naiveRank(series.map((x) => x.value), 299, 252));
  const b = T.rankSnapshot(series, { window: 52, thresholdPct: 70, historyN: 3, keepValue: false });
  assert.ok(!("value" in b) && !("value" in b.history[0]));
  assert.match(T.rankSnapshot(series.slice(0, 10), { window: 52, thresholdPct: 70, historyN: 3 }).error, /足りません/);
});

test("HY OAS の代わりの候補（CP 金利差・NFCI）は計算しない（2026-11-02 決定。SPEC 10-2）", () => {
  assert.deepEqual(Object.keys(cfg.TRIAL).sort(), ["http", "maxFetchesPerTarget", "minRefetchMinutes", "ratesVol", "staleDays"]);
  assert.deepEqual(Object.keys(T).sort(), ["TrialError", "parseParYieldCsv", "parseParYieldXml", "rankSnapshot", "realizedVolSeries"]);
});

test("必要な行の数：20＋252＋60−1＝331行で、履歴60個がそろう（330行では59個）", () => {
  const R = cfg.TRIAL.ratesVol;
  assert.equal(ratesVolRowsNeeded(R), 331);
  const all = H.syntheticYields("2024-01-01", "2026-10-29");
  for (const [n, hist] of [[331, 60], [330, 59]]) {
    const snap = T.rankSnapshot(T.realizedVolSeries(all.slice(-n), TEN, R.lookback), { window: R.window, thresholdPct: 80, historyN: R.historyN, keepValue: true });
    assert.equal(snap.history.length, hist, `${n}行`);
  }
});

// ---------- run-daily との結合 ----------
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "risk-trial-"));
const readRisk = (dir) => JSON.parse(fs.readFileSync(path.join(dir, "risk.json"), "utf8"));
// to＝VIX の最新日、ratesTo＝米国債の最新日（省略時は to と同じ）。fail に URL の断片 → HTTPステータス
// missing＝まだファイルが無い年（米財務省の年ごとのファイルが 404。CSV・XMLとも）
function server({ to = "2026-10-29", ratesTo = to, ratesFrom = "2023-06-01", fail = {}, missing = [] } = {}) {
  const calls = [];
  const yields = H.syntheticYields(ratesFrom, ratesTo);
  const fetchImpl = async (url) => {
    calls.push(url);
    for (const [frag, st] of Object.entries(fail)) if (url.includes(frag)) return new Response("x", { status: st });
    const f = H.treasuryFileOf(url);
    if (f && missing.includes(Number(f.year))) return new Response("<html>404 Page not found</html>", { status: 404 });
    if (f) return new Response(f.kind === "csv" ? H.toTreasuryCsv(yields, f.year) : H.toTreasuryXml(yields, f.year), { status: 200 });
    if (url.includes("cdn-api.cboe.com")) return new Response(H.toCboeCsv(H.syntheticRows("2024-06-03", to)), { status: 200 });
    return new Response("not found", { status: 404 });
  };
  return { fetchImpl, calls, n: (frag) => calls.filter((u) => u.includes(frag)).length };
}
const go = (dir, srv, now, argv = [], logs = []) =>
  run({ argv, nowMs: H.jst(now), fetchImpl: srv.fetchImpl, sleep: async () => {}, dataDir: dir, log: (m) => logs.push(m), env: {} });

test("米国債の値動きを risk.json の trial に出す（キー名は試し運転として足したときのまま）", async () => {
  const dir = tmp(), srv = server();
  assert.equal(await go(dir, srv, "2026-10-30 10:00"), 0);
  const t = readRisk(dir).trial;
  assert.match(t.note, /swing-flow の記事が 2026-11-06 から使っている/);
  assert.equal(t.attempts, 1);
  assert.equal(t.rates_vol.date, "2026-10-29");
  assert.equal(t.rates_vol.threshold_pct, 80);
  assert.equal(t.rates_vol.window, 252);
  assert.equal(t.rates_vol.history.length, 60);
  assert.equal(typeof t.rates_vol.value, "number");
  assert.ok(!("cp_spread" in t) && !("nfci_credit" in t));
  assert.deepEqual(t.warnings, []);
  // FRB・シカゴ連銀へは接続しない
  assert.ok(srv.calls.every((u) => !u.includes("federalreserve.gov") && !u.includes("chicagofed.org")));
  // 素朴な計算と一致（米国債の値動き）
  const rows = H.syntheticYields("2023-06-01", "2026-10-29");
  const s = T.realizedVolSeries(rows, TEN, 20);
  const vals = s.map((x) => x.value), i = vals.length - 1;
  assert.equal(t.rates_vol.rank_pct, H.naiveRank(vals, i, 252));
});

test("年ごとのCSV：10月は今年と前の年の2つで足りる。1月の初めは今年が空なので3年分。途中の年が失敗したら米国債の値動きだけ失敗", async () => {
  const srv = server();
  await go(tmp(), srv, "2026-10-30 10:00");
  assert.deepEqual([2026, 2025, 2024, 2023].map((y) => srv.n(`rates-${y}.csv`)), [1, 1, 0, 0]);

  const dir = tmp(), srvJan = server({ to: "2026-12-31" });
  assert.equal(await go(dir, srvJan, "2027-01-04 10:00"), 0);
  assert.deepEqual([2027, 2026, 2025, 2024].map((y) => srvJan.n(`rates-${y}.csv`)), [1, 1, 1, 0]);
  assert.equal(readRisk(dir).trial.rates_vol.date, "2026-12-31");
  assert.equal(readRisk(dir).trial.rates_vol.history.length, 60);

  // ちょうど331行そろった年で止まる（330行なら、さらに前の年を取りに行く）
  const all = H.syntheticYields("2025-01-01", "2026-10-29");
  for (const [n, years] of [[331, [1, 1, 0]], [330, [1, 1, 1]]]) {
    const srvN = server({ ratesFrom: all[all.length - n].date });
    await go(tmp(), srvN, "2026-10-30 10:00");
    assert.deepEqual([2026, 2025, 2024].map((y) => srvN.n(`rates-${y}.csv`)), years, `${n}行`);
  }

  // 途中の年のCSVだけ失敗：同じ財務省のXMLで取り直す（値は同じ）
  const dir2 = tmp(), srvCsvFail = server({ fail: { "rates-2025.csv": 503 } });
  assert.equal(await go(dir2, srvCsvFail, "2026-10-30 10:00"), 0);
  const r2 = readRisk(dir2).trial.rates_vol;
  assert.equal(r2.date, "2026-10-29");
  assert.equal(r2.source_format, "xml");
  assert.match(r2.csv_error, /HTTP 503 \(treasury:csv:2025\)/);
  assert.equal(srvCsvFail.n("rates-2025.csv"), 1 + cfg.TRIAL.http.retries);
  assert.deepEqual([2026, 2025, 2024].map((y) => srvCsvFail.n(`rates-${y}.xml`)), [1, 1, 0]);

  // CSV・XMLとも失敗し、前回の値も無い：値が無いので、取りに行ったこの実行を赤くし、generation の警告にも書く
  // （errors には入れない。VIX は更新する）
  const dir3 = tmp(), srvFail = server({ fail: { "rates-2025.": 503 } });
  assert.equal(await go(dir3, srvFail, "2026-10-30 10:00"), 1);
  const r = readRisk(dir3);
  assert.match(r.trial.rates_vol.error, /米国債の値動き：CSV=HTTP 503 \(treasury:csv:2025\)／XML=HTTP 503 \(treasury:xml:2025\)/);
  assert.equal(srvFail.n("rates-2025.csv"), 1 + cfg.TRIAL.http.retries);
  assert.equal(r.generation.status, "warning");
  assert.deepEqual(r.generation.errors, []);
  assert.equal(r.vix.date, "2026-10-29");
});

test("米財務省の取得先（2026-12-02 から）：年ごとのファイル。新しいファイルの実データの一部を読める", async () => {
  const url = cfg.TRIAL.ratesVol.csvUrl(2026);
  assert.equal(url, "https://home.treasury.gov/resource-center/data-chart-center/interest-rates/daily-treasury-rate-archives/par-yield-curve-rates-2026.csv");
  // 2026-12-02 に取得した par-yield-curve-rates-2026.csv の先頭（rates/ の試験と同じもの。見出し行は旧取得先の ust-2026-tail.csv と同じ）
  const text = fs.readFileSync(path.join(__dirname, "..", "..", "rates", "test", "fixtures", "ust-archive-2026-head.csv"), "utf8");
  const rows = T.parseParYieldCsv(text, TEN);
  assert.deepEqual(rows.map((r) => r.date), ["2026-11-27", "2026-11-30", "2026-12-01"]);
  assert.deepEqual(rows[1].bp, { "2 Yr": 474, "5 Yr": 476, "10 Yr": 493, "30 Yr": 531 });
  assert.deepEqual(rows[2].bp, { "2 Yr": 484, "5 Yr": 489, "10 Yr": 506, "30 Yr": 541 });
  // 実行しても、旧取得先（daily-treasury-rates.csv/<年>/all?…）へは接続しない
  const srv = server();
  await go(tmp(), srv, "2026-10-30 10:00");
  assert.ok(srv.calls.includes(url.replace("2026.csv", "2025.csv")) && srv.calls.includes(url));
  assert.ok(srv.calls.every((u) => !u.includes("daily-treasury-rates.csv")));
});
test("年初（米東部の1月）に今年のファイルが HTTP 404 なら、前の年のファイルで続ける。1月以外の404・前の年の404・今年の404以外の失敗は失敗（1月は米東部の日付で決める）", async () => {
  // 2027-01-04（月）10:00 JST＝米東部 1/3：2027年のファイルはまだ無い（新しい取得先は 404 になりうる）
  const dir = tmp(), srv = server({ to: "2026-12-31", missing: [2027] });
  assert.equal(await go(dir, srv, "2027-01-04 10:00"), 0);
  const t = readRisk(dir).trial;
  assert.equal(t.rates_vol.date, "2026-12-31");
  assert.equal(t.rates_vol.history.length, 60);
  assert.ok(!("error" in t.rates_vol) && !("last_error" in t.rates_vol));
  assert.deepEqual(t.warnings, []);
  // 404 は再試行しない（1回ずつ）。2026年だけでは331行に届かないので、2025年まで取る
  assert.deepEqual([2027, 2026, 2025, 2024].map((y) => srv.n(`rates-${y}.csv`)), [1, 1, 1, 0]);

  // 1月以外（12月）に今年のファイルが404なら失敗（前の年へは進まない）
  // （前回の値が無いので、値が無い：実行は赤、generation は警告。errors には入れない）
  const dir2 = tmp(), srv2 = server({ to: "2026-12-01", missing: [2026] });
  assert.equal(await go(dir2, srv2, "2026-12-02 10:00"), 1);
  const t2 = readRisk(dir2).trial;
  assert.match(t2.rates_vol.error, /HTTP 404 \(treasury:csv:2026\)/);
  assert.equal(srv2.n("rates-2025.csv"), 0);
  assert.equal(readRisk(dir2).generation.status, "warning");
  assert.deepEqual(readRisk(dir2).generation.errors, []);

  // 1月でも、前の年のファイルが404なら失敗
  const dir3 = tmp(), srv3 = server({ to: "2026-12-31", missing: [2027, 2026] });
  assert.equal(await go(dir3, srv3, "2027-01-04 10:00"), 1);
  assert.match(readRisk(dir3).trial.rates_vol.error, /HTTP 404 \(treasury:csv:2026\)/);

  // 1月でも、今年のファイルの 404 以外の失敗（503 など）は失敗（前の年へは進まない）。
  // CSV・XMLとも503なら失敗（CSVだけの503はXMLへ切り替える。下の「年初の扱いは404・今年のファイルだけ」の試験）
  const dir4 = tmp(), srv4 = server({ to: "2026-12-31", fail: { "rates-2027.": 503 } });
  assert.equal(await go(dir4, srv4, "2027-01-04 10:00"), 1);
  assert.match(readRisk(dir4).trial.rates_vol.error, /CSV=HTTP 503 \(treasury:csv:2027\)／XML=HTTP 503 \(treasury:xml:2027\)/);
  assert.equal(srv4.n("rates-2026."), 0);

  // 1月かどうかは米東部の日付で決める：2027-01-01 9:00 JST は米東部 2026-12-31 なので、2026年のファイルの404は失敗
  const dir5 = tmp(), srv5 = server({ to: "2026-12-31", missing: [2026] });
  assert.equal(await go(dir5, srv5, "2027-01-01 09:00"), 1);
  assert.match(readRisk(dir5).trial.rates_vol.error, /HTTP 404 \(treasury:csv:2026\)/);
  assert.equal(srv5.n("rates-2025.csv"), 0);
});

test("米国債の値動きの取得に失敗しても errors にはしない（記事の作成を止めないため）。値が無ければ、取りに行った実行を赤くし generation の警告に書く。取り直しでは Cboe へ接続しない", async () => {
  const dir = tmp(), srv = server({ fail: { "daily-treasury-rate-archives/": 404 } });
  const logs = [];
  assert.equal(await go(dir, srv, "2026-10-30 10:00", [], logs), 1);
  const r = readRisk(dir);
  assert.equal(r.generation.status, "warning");
  assert.deepEqual(r.generation.errors, []);
  assert.match(r.generation.warnings.join("\n"), /^米国債の値動き：値がありません（CSV=HTTP 404 .*）。記事（swing-flow）は米国債の値動きの行を作れません/m);
  assert.match(r.trial.rates_vol.error, /HTTP 404/);
  assert.equal(r.trial.warnings.length, 1);
  assert.match(logs.join("\n"), /::warning title=米国債の値動き（記事に使用）::米国債の値動き：CSV=HTTP 404 .*／XML=HTTP 404/);
  assert.match(logs.join("\n"), /::error title=米国債の値動き（記事に使用）::米国債の値動き：値がありません/);
  assert.equal(r.vix.date, "2026-10-29");
  const out = [];
  assert.equal(await go(dir, server(), "2026-10-30 10:05", ["--check-fresh"], out), 0);
  assert.match(out.join("\n"), /米国債の値動き（記事に使用。キーは trial\.rates_vol）: 米国債の値動き 取得失敗／要確認：値がありません/);
  // 60分たってから取り直すと、成功の値に置き換わる。VIX は最新なので Cboe へは接続しない
  const srv2 = server();
  assert.equal(await go(dir, srv2, "2026-10-30 11:05", ["--if-stale"]), 0);
  assert.equal(srv2.n("cdn-api.cboe.com"), 0);
  assert.ok(srv2.n("daily-treasury-rate-archives/") >= 1);
  const t = readRisk(dir).trial;
  assert.equal(t.rates_vol.date, "2026-10-29");
  assert.equal(t.attempts, 2);
  assert.deepEqual(t.warnings, []);
  const out2 = [];
  assert.equal(await go(dir, server(), "2026-10-30 11:10", ["--check-fresh"], out2), 0);
  assert.match(out2.join("\n"), /米国債の値動き（記事に使用。キーは trial\.rates_vol）: 米国債の値動き 2026-10-29 順位[\d.]+%$/m);
  // 値が取れたので、知らせは消える
  assert.equal(readRisk(dir).generation.status, "ok");
});

test("取得先：米財務省の年ごとのファイル（2026-12-01 の作り替え後）を取る。旧取得先（daily-treasury-rates.csv）は使わない。ふだんはXMLを取らない", async () => {
  const srv = server();
  await go(tmp(), srv, "2026-10-30 10:00");
  const base = "https://home.treasury.gov/resource-center/data-chart-center/interest-rates/daily-treasury-rate-archives";
  assert.ok(srv.calls.includes(`${base}/par-yield-curve-rates-2026.csv`) && srv.calls.includes(`${base}/par-yield-curve-rates-2025.csv`), srv.calls.join("\n"));
  assert.ok(!srv.calls.some((u) => u.includes("daily-treasury-rates.csv")));
  assert.equal(srv.n(".xml"), 0);
  // 予備のXMLの取得先（CSVが取れないときだけ使うので、ここで正しいことを確かめておく）
  assert.equal(cfg.TRIAL.ratesVol.xmlUrl(2026), `${base}/par-yield-curve-rates-2026.xml`);
});

test("CSVが404：同じ財務省のXMLの値を使う。順位・履歴はCSVのときと同じ。source_format・csv_error・注釈で知らせ、実行は赤くしない", async () => {
  const dirCsv = tmp();
  await go(dirCsv, server(), "2026-10-30 10:00");
  const viaCsv = readRisk(dirCsv).trial.rates_vol;
  const dir = tmp(), srv = server({ fail: { "rates-2026.csv": 404 } }), logs = [];
  assert.equal(await go(dir, srv, "2026-10-30 10:00", [], logs), 0);
  const r = readRisk(dir);
  const { source_format, csv_error, ...rest } = r.trial.rates_vol;
  assert.deepEqual(rest, viaCsv);
  assert.equal(source_format, "xml");
  assert.match(csv_error, /HTTP 404 \(treasury:csv:2026\)/);
  assert.ok(srv.calls.includes(cfg.TRIAL.ratesVol.xmlUrl(2026)) && srv.calls.includes(cfg.TRIAL.ratesVol.xmlUrl(2025)));
  assert.ok(!("last_error" in r.trial.rates_vol) && !("error" in r.trial.rates_vol));
  assert.equal(r.trial.warnings.length, 1);
  assert.match(logs.join("\n"), /::warning title=米国債の値動き（記事に使用）::米国債の値動き：財務省のCSVを取得できず、同じ財務省のXMLの値を使いました/);
  assert.ok(!logs.some((m) => m.startsWith("::error")));
  assert.equal(r.generation.status, "ok");
  // 10月の404は年初の扱いにしない（CSVで前の年へは進まず、XMLへ切り替える）
  assert.equal(srv.n("rates-2025.csv"), 0);
  // 失敗の扱いではないので、次の --if-stale で取り直さない（待っている日付の値はある）
  const again = server();
  await go(dir, again, "2026-10-30 11:10", ["--if-stale"]);
  assert.equal(again.n("daily-treasury-rate-archives/"), 0);
});

test("年初：2027年のファイルがまだ無く404でも（米東部の1月）、前の年から続ける（警告なし）。1月以外の404は失敗", async () => {
  const dir = tmp(), srv = server({ to: "2026-12-31", missing: [2027] }), logs = [];
  assert.equal(await go(dir, srv, "2027-01-04 10:00", [], logs), 0);
  const rv = readRisk(dir).trial.rates_vol;
  assert.equal(rv.date, "2026-12-31");
  assert.equal(rv.history.length, 60);
  assert.ok(!("source_format" in rv) && !("last_error" in rv) && !("error" in rv));
  assert.deepEqual(readRisk(dir).trial.warnings, []);
  assert.deepEqual([2027, 2026, 2025, 2024].map((y) => srv.n(`rates-${y}.csv`)), [1, 1, 1, 0]);
  // 今年のXMLも無いことを1回だけ確かめる（CSVだけの不具合と区別するため）。前の年のXMLは取らない
  assert.deepEqual([2027, 2026].map((y) => srv.n(`rates-${y}.xml`)), [1, 0]);
  assert.ok(!logs.some((m) => m.includes("::warning title=米国債の値動き")));
  assert.ok(logs.some((m) => /財務省の2027年のファイルはまだありません（年初のため、前の年から計算します）/.test(m)), logs.join("\n"));

  // 10月に今年のファイルが無い（CSV・XMLとも404）のは、取得先が変わった等の失敗として扱う
  const dir2 = tmp(), srv2 = server({ missing: [2026] });
  assert.equal(await go(dir2, srv2, "2026-10-30 10:00"), 1); // 前回の値が無いので、値が無い（赤）
  assert.match(readRisk(dir2).trial.rates_vol.error, /CSV=HTTP 404 \(treasury:csv:2026\)／XML=HTTP 404 \(treasury:xml:2026\)/);
  assert.equal(srv2.n("rates-2025."), 0);
});

test("年初の扱いは、今年の行をまだ一度も得ていない間だけ：1月でも、今年の値を得た後の404は失敗（前回の値を残して last_error）", async () => {
  const dir = tmp();
  assert.equal(await go(dir, server({ to: "2027-01-05" }), "2027-01-06 10:00"), 0);
  assert.equal(readRisk(dir).trial.rates_vol.date, "2027-01-05");
  // 11:30（手動の実行）：2027年のCSV・XMLが404。去年の12/31に戻さない
  assert.equal(await go(dir, server({ to: "2027-01-05", missing: [2027] }), "2027-01-06 11:30"), 0);
  const rv = readRisk(dir).trial.rates_vol;
  assert.equal(rv.date, "2027-01-05");
  assert.match(rv.last_error, /CSV=HTTP 404 \(treasury:csv:2027\)／XML=HTTP 404 \(treasury:xml:2027\)/);
});

test("年初の扱いは404・今年のファイルだけ：1月でも、503 は取り直しの対象、前の年の404は失敗。今年のCSVだけ404でXMLに行があればXMLへ", async () => {
  // 今年のCSVが503：年初の扱いにせず、XMLへ切り替える
  const dir1 = tmp(), srv1 = server({ to: "2027-01-07", fail: { "rates-2027.csv": 503 } });
  assert.equal(await go(dir1, srv1, "2027-01-08 10:00"), 0);
  const a = readRisk(dir1).trial.rates_vol;
  assert.equal(a.date, "2027-01-07"); assert.equal(a.source_format, "xml");
  assert.match(a.csv_error, /HTTP 503 \(treasury:csv:2027\)/);
  // 今年のCSVだけ404で、今年のXMLに行がある：CSVだけの不具合としてXMLの値を使う（去年の12/31にしない）
  const dir2 = tmp(), srv2 = server({ to: "2027-01-07", fail: { "rates-2027.csv": 404 } });
  assert.equal(await go(dir2, srv2, "2027-01-08 10:00"), 0);
  const b = readRisk(dir2).trial.rates_vol;
  assert.equal(b.date, "2027-01-07"); assert.equal(b.source_format, "xml");
  assert.match(b.csv_error, /2027年の行がありません（同じ年のXMLにはあります）/);
  assert.equal(srv2.n("rates-2027.xml"), 1, "今年のXMLは1回だけ取る");
  // 前の年（2026年）のファイルが404：年初の扱いにしない（失敗）
  const dir3 = tmp(), srv3 = server({ to: "2026-12-31", missing: [2026, 2027] });
  assert.equal(await go(dir3, srv3, "2027-01-04 10:00"), 1); // 前回の値が無いので、値が無い（赤）
  assert.match(readRisk(dir3).trial.rates_vol.error, /CSV=HTTP 404 \(treasury:csv:2026\)／XML=HTTP 404 \(treasury:xml:2026\)/);
});

test("1月：今年のCSVが404で、今年のXMLも確かめられない（503・HTMLのページ）ときは、年初として前の年から続ける", async () => {
  for (const [name, xmlRes] of [["503", () => new Response("x", { status: 503 })], ["HTML", () => new Response("<html>maintenance</html>", { status: 200 })]]) {
    const base = server({ to: "2026-12-31", missing: [2027] }), logs = [], dir = tmp();
    const srv = { ...base, fetchImpl: async (url) => (url.endsWith("rates-2027.xml") ? xmlRes() : base.fetchImpl(url)) };
    assert.equal(await go(dir, srv, "2027-01-04 10:00", [], logs), 0, name);
    const rv = readRisk(dir).trial.rates_vol;
    assert.equal(rv.date, "2026-12-31", name);
    assert.ok(!("error" in rv) && !("last_error" in rv) && !("source_format" in rv), name);
    assert.equal(logs.filter((m) => m.includes("財務省の2027年のファイルはまだありません")).length, 1, name);
  }
});

test("年初のログは、XMLの経路で前の年へ進んだときも出す。CSV・XMLの両方で進んでも1回だけ", async () => {
  // 今年のCSVが503 → XMLへ。XMLの今年は404（年初）なので前の年から
  const logs = [], dir = tmp();
  assert.equal(await go(dir, server({ to: "2026-12-31", missing: [2027], fail: { "rates-2027.csv": 503 } }), "2027-01-04 10:00", [], logs), 0);
  assert.equal(readRisk(dir).trial.rates_vol.source_format, "xml");
  assert.equal(readRisk(dir).trial.rates_vol.date, "2026-12-31");
  assert.equal(logs.filter((m) => m.includes("財務省の2027年のファイルはまだありません")).length, 1);
  // CSVの経路で年初として進んだあと、前の年のCSVが失敗してXMLへ（XMLでも今年は無い）：ログは1回
  const logs2 = [], dir2 = tmp();
  assert.equal(await go(dir2, server({ to: "2026-12-31", missing: [2027], fail: { "rates-2025.csv": 503 } }), "2027-01-04 10:00", [], logs2), 0);
  assert.equal(readRisk(dir2).trial.rates_vol.source_format, "xml");
  assert.equal(logs2.filter((m) => m.includes("財務省の2027年のファイルはまだありません")).length, 1);
});

test("今年のファイルが空の本文（1月以外）は「行が無い」として扱わない：前の年の値に戻さず、前回の値を残して last_error", async () => {
  const dir = tmp();
  assert.equal(await go(dir, server(), "2026-10-30 10:00"), 0);
  const before = readRisk(dir).trial.rates_vol;
  const calls = [];
  const yields = H.syntheticYields("2023-06-01", "2026-10-29");
  const fetchImpl = async (url) => {
    calls.push(url);
    const f = H.treasuryFileOf(url);
    if (f && f.year === "2026") return new Response("", { status: 200 });
    if (f) return new Response(f.kind === "csv" ? H.toTreasuryCsv(yields, f.year) : H.toTreasuryXml(yields, f.year), { status: 200 });
    if (url.includes("cdn-api.cboe.com")) return new Response(H.toCboeCsv(H.syntheticRows("2024-06-03", "2026-10-29")), { status: 200 });
    return new Response("not found", { status: 404 });
  };
  assert.equal(await run({ argv: [], nowMs: H.jst("2026-10-30 12:00"), fetchImpl, sleep: async () => {}, dataDir: dir, log: () => {}, env: {} }), 0);
  const rv = readRisk(dir).trial.rates_vol;
  assert.equal(rv.date, before.date);
  assert.deepEqual(rv.history, before.history);
  assert.match(rv.last_error, /CSV=財務省CSV: 中身が空です／XML=財務省XML: entry がありません/);
  assert.ok(!calls.some((u) => u.includes("rates-2025.")), "前の年へは進まない");
});

test("前回の値より古い日付に戻さない：取得したファイルが前回より古い日付までしか無ければ、前回の値を残して last_error", async () => {
  const dir = tmp();
  assert.equal(await go(dir, server(), "2026-10-30 10:00"), 0);
  const before = readRisk(dir).trial.rates_vol;
  assert.equal(before.date, "2026-10-29");
  assert.equal(await go(dir, server({ ratesTo: "2026-10-20" }), "2026-10-30 11:30"), 0); // 手動の実行
  const rv = readRisk(dir).trial.rates_vol;
  assert.equal(rv.date, "2026-10-29");
  assert.deepEqual(rv.history, before.history);
  assert.match(rv.last_error, /最新日 2026-10-20 が、前回の値の日付 2026-10-29 より古い/);
});

// 米財務省のファイルの中身を年ごとに差し替えられる試験用の取得（csv／xml：その形式の行。null なら 503）
function treasuryServer({ csv, xml, to = "2026-10-29" }) {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    const f = H.treasuryFileOf(url);
    const rows = f && (f.kind === "csv" ? csv : xml);
    if (f && rows === null) return new Response("x", { status: 503 });
    if (f) return new Response(f.kind === "csv" ? H.toTreasuryCsv(rows, f.year) : H.toTreasuryXml(rows, f.year), { status: 200 });
    if (url.includes("cdn-api.cboe.com")) return new Response(H.toCboeCsv(H.syntheticRows("2024-06-03", to)), { status: 200 });
    return new Response("not found", { status: 404 });
  };
  return { fetchImpl, calls, n: (frag) => calls.filter((u) => u.includes(frag)).length };
}
// 各年の9〜10月だけ行がある（どの年のファイルも読めるが、4年分を合わせても331行に足りない）
const autumnOnly = () => [2023, 2024, 2025, 2026].flatMap((y) => H.syntheticYields(`${y}-09-01`, y === 2026 ? "2026-10-29" : `${y}-10-31`));

test("CSVが失敗し、XMLも行が足りないとき：失敗の理由にCSV・XMLの両方を書き、「XMLの値を使いました」とは書かない", async () => {
  // (a) XMLはどの年も読めるが、合わせても行が足りない（順位の計算まで進んで足りない）
  const dir = tmp(), srv = treasuryServer({ csv: null, xml: autumnOnly() });
  assert.equal(await go(dir, srv, "2026-10-30 10:00"), 1); // 前回の値が無いので、値が無い（赤）
  const t = readRisk(dir).trial;
  assert.match(t.rates_vol.error, /CSV=HTTP 503 \(treasury:csv:2026\)／XML=値が\d+個しかなく、順位に必要な252個に足りません/);
  assert.deepEqual(Object.keys(t.rates_vol), ["error"]);
  assert.equal(t.warnings.length, 1);
  assert.ok(!t.warnings.some((w) => w.includes("XMLの値を使いました")));
  // (b) XMLは2026年分しか行が無く、前の年は空のフィード（10月なので「行が無い」は失敗）
  const dir2 = tmp(), srv2 = treasuryServer({ csv: null, xml: H.syntheticYields("2026-09-01", "2026-10-29") });
  assert.equal(await go(dir2, srv2, "2026-10-30 10:00"), 1);
  const t2 = readRisk(dir2).trial;
  assert.match(t2.rates_vol.error, /CSV=HTTP 503 \(treasury:csv:2026\)／XML=財務省XML: entry がありません/);
  assert.ok(!t2.warnings.some((w) => w.includes("XMLの値を使いました")));
});

test("CSVは読めるが行が足りないとき：XMLの値を使う（csv_error に足りない理由）", async () => {
  const full = H.syntheticYields("2023-06-01", "2026-10-29");
  const dir = tmp(), srv = treasuryServer({ csv: autumnOnly(), xml: full });
  assert.equal(await go(dir, srv, "2026-10-30 10:00"), 0);
  const rv = readRisk(dir).trial.rates_vol;
  assert.equal(rv.date, "2026-10-29");
  assert.equal(rv.source_format, "xml");
  assert.match(rv.csv_error, /値が\d+個しかなく、順位に必要な252個に足りません/);
  assert.ok(!("error" in rv) && !("last_error" in rv));
});

test("米東部の今日より先の日付の行があれば使わない（ファイルの誤り）。前回の値があれば残して last_error、無ければ error", async () => {
  // 10/30 10:00 JST＝米東部 10/29。ファイルに 11/27 までの行がある
  const dir = tmp();
  assert.equal(await go(dir, server({ ratesTo: "2026-11-27" }), "2026-10-30 10:00"), 1); // 前回の値が無いので、値が無い（赤）
  assert.match(readRisk(dir).trial.rates_vol.error,
    /CSV=取得したファイルの最新日 2026-11-27 が、米東部の今日（2026-10-29）より先です.*／XML=取得したファイルの最新日 2026-11-27 が/);
  const dir2 = tmp();
  assert.equal(await go(dir2, server(), "2026-10-30 10:00"), 0);
  const before = readRisk(dir2).trial.rates_vol;
  assert.equal(await go(dir2, server({ ratesTo: "2026-11-27" }), "2026-10-30 11:30"), 0); // 手動の実行
  const rv = readRisk(dir2).trial.rates_vol;
  assert.equal(rv.date, "2026-10-29");
  assert.deepEqual(rv.history, before.history);
  assert.match(rv.last_error, /最新日 2026-11-27 が、米東部の今日（2026-10-29）より先です/);
});

test("前回の値の日付が米東部の今日より先（以前の版が書いた誤った値）なら、古い日付に戻さない確認をせず、正しい値に置き換える", async () => {
  const dir = tmp();
  assert.equal(await go(dir, server(), "2026-10-30 10:00"), 0);
  const p = path.join(dir, "risk.json"), doc = JSON.parse(fs.readFileSync(p, "utf8"));
  doc.trial.rates_vol.date = "2026-11-27"; // 誤って先の日付の値が残っている状態
  fs.writeFileSync(p, JSON.stringify(doc, null, 2) + "\n");
  assert.equal(await go(dir, server(), "2026-10-30 11:30"), 0); // 手動の実行
  const rv = readRisk(dir).trial.rates_vol;
  assert.equal(rv.date, "2026-10-29");
  assert.ok(!("last_error" in rv) && !("error" in rv));
});

test("失敗したときは、前回の正しい値を残して last_error を付ける", async () => {
  const dir = tmp();
  // 8:00：米国債は 10/28 まで（10/29 の値はまだ）
  assert.equal(await go(dir, server({ ratesTo: "2026-10-28" }), "2026-10-30 08:00"), 0);
  const before = readRisk(dir).trial.rates_vol;
  assert.equal(before.date, "2026-10-28");
  // 9:05：取り直したが失敗
  assert.equal(await go(dir, server({ fail: { "daily-treasury-rate-archives/": 404 } }), "2026-10-30 09:05", ["--if-stale"]), 0);
  const t = readRisk(dir).trial;
  assert.equal(t.rates_vol.date, "2026-10-28");
  assert.equal(t.rates_vol.rank_pct, before.rank_pct);
  assert.deepEqual(t.rates_vol.history, before.history);
  assert.match(t.rates_vol.last_error, /HTTP 404/);
  assert.equal(t.attempts, 2);
  const out = [];
  await go(dir, server(), "2026-10-30 09:10", ["--check-fresh"], out);
  assert.match(out.join("\n"), /米国債の値動き 2026-10-28 順位[\d.]+%（直近の取得は失敗。前回の値）/);
  // 10:10：成功すると last_error は消える
  assert.equal(await go(dir, server(), "2026-10-30 10:10", ["--if-stale"]), 0);
  const t2 = readRisk(dir).trial;
  assert.equal(t2.rates_vol.date, "2026-10-29");
  assert.ok(!("last_error" in t2.rates_vol));
  assert.equal(t2.attempts, 3);
  // ここまでで 10/29 を待つ3回を使い切ったので、手動で失敗させても、次の --if-stale では取らない（上限）
  assert.equal(await go(dir, server({ fail: { "daily-treasury-rate-archives/": 404 } }), "2026-10-30 11:15"), 0);
  const srvCap = server();
  await go(dir, srvCap, "2026-10-30 12:20", ["--if-stale"]);
  assert.equal(srvCap.n("daily-treasury-rate-archives/"), 0);
});

test("値が最新のときに（手動の実行で）失敗しても、上限に達していなければ次の --if-stale で取り直す", async () => {
  const dir = tmp();
  assert.equal(await go(dir, server(), "2026-10-30 10:00"), 0); // 1回目：10/29 まで（最新）
  assert.equal(await go(dir, server({ fail: { "daily-treasury-rate-archives/": 404 } }), "2026-10-30 11:00"), 0); // 2回目（手動）：失敗
  assert.match(readRisk(dir).trial.rates_vol.last_error, /HTTP 404/);
  const early = server();
  await go(dir, early, "2026-10-30 11:30", ["--if-stale"]); // 60分たっていない
  assert.equal(early.n("daily-treasury-rate-archives/"), 0);
  const srv = server();
  assert.equal(await go(dir, srv, "2026-10-30 12:05", ["--if-stale"]), 0); // 3回目：取り直して成功
  assert.ok(srv.n("daily-treasury-rate-archives/") >= 1);
  assert.equal(srv.n("cdn-api.cboe.com"), 0);
  const t = readRisk(dir).trial;
  assert.ok(!("last_error" in t.rates_vol));
  assert.equal(t.attempts, 3);
});

test("残した前回の値の古さは、そのときの日付で計算し直す", async () => {
  const dir = tmp();
  assert.equal(await go(dir, server({ ratesTo: "2026-10-28" }), "2026-10-30 08:00"), 0);
  assert.ok(!readRisk(dir).trial.rates_vol.stale);
  // 11/06：取得に失敗。残した 10/28 の値は9日前なので古い（待っている 11/05 の1つ前〈11/04〉より古いので、1回目から赤）
  assert.equal(await go(dir, server({ to: "2026-11-05", fail: { "daily-treasury-rate-archives/": 404 } }), "2026-11-06 10:00", ["--if-stale"]), 1);
  const t = readRisk(dir).trial;
  assert.equal(t.rates_vol.date, "2026-10-28");
  assert.equal(t.rates_vol.stale, true);
  assert.match(t.rates_vol.last_error, /HTTP 404/);
  assert.equal(t.warnings.length, 2);
});

test("取りに行くのは、待っている米国の日付ごとに3回まで：値が届かない日に30分ごとに起動しても3回で止まり、夜中の起動で回数を使わない", async () => {
  const dir = tmp();
  const srv = server({ ratesTo: "2026-10-28" }); // 10/29 の値がいつまでも届かない（VIX は 10/29 まで）
  const hhmm = (m) => `${String(Math.floor(m / 60) % 24).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
  let fetchRounds = 0, writes = 0, last = null;
  // 10/30 8:00〜23:30（日本時間）。待っている日付は米国の 10/29
  let reds = 0;
  for (let m = 8 * 60; m <= 23 * 60 + 30; m += 30) {
    const before = srv.n("daily-treasury-rate-archives/");
    const code = await go(dir, srv, `2026-10-30 ${hhmm(m)}`, m === 8 * 60 ? [] : ["--if-stale"]);
    const fetched = srv.n("daily-treasury-rate-archives/") > before;
    if (fetched) fetchRounds++;
    // 赤くするのは、3回目（取り直しを使い切った）の実行だけ。取りに行かない起動は赤くしない
    assert.equal(code, fetched && fetchRounds === cfg.TRIAL.maxFetchesPerTarget ? 1 : 0, `10/30 ${hhmm(m)}`);
    if (code) reds++;
    const txt = fs.readFileSync(path.join(dir, "risk.json"), "utf8");
    if (txt !== last) { writes++; last = txt; }
  }
  assert.equal(fetchRounds, cfg.TRIAL.maxFetchesPerTarget);
  assert.equal(writes, cfg.TRIAL.maxFetchesPerTarget);
  assert.equal(reds, 1);
  assert.match(readRisk(dir).generation.warnings.join("\n"), /米国債の値動き：待っている米国 2026-10-29 の値が、3回取りに行っても入っていません（最新は 2026-10-28。取得はできたが、その日の行が無い）/);
  assert.equal(srv.n("cdn-api.cboe.com"), 1);
  assert.equal(readRisk(dir).trial.attempts, 3);
  assert.equal(readRisk(dir).trial.attempts_for, "us:2026-10-29");
  // 10/31 0:00〜7:00：日本時間の日付は変わったが、待っている日付は同じ 10/29 なので取りに行かない
  for (let m = 0; m <= 7 * 60; m += 30) {
    const before = srv.n("daily-treasury-rate-archives/");
    await go(dir, srv, `2026-10-31 ${hhmm(m)}`, ["--if-stale"]);
    assert.equal(srv.n("daily-treasury-rate-archives/"), before, `10/31 ${hhmm(m)}`);
  }
  // 10/31 7:30（米東部 10/30 18:30）：待っている日付が 10/30 に変わり、また取りに行ける
  const before = srv.n("daily-treasury-rate-archives/");
  await go(dir, srv, "2026-10-31 07:30", ["--if-stale"]);
  assert.ok(srv.n("daily-treasury-rate-archives/") > before);
  assert.equal(readRisk(dir).trial.attempts, 1);
  assert.equal(readRisk(dir).trial.attempts_for, "us:2026-10-30");
});

test("取り直しの条件：待っている米国の日付の値が無いとき・前回失敗したときだけ。60分は待つ。同じ日付で3回まで", () => {
  const T29 = "us:2026-10-29";
  const base = (fetched, rvDate, extra = {}) => ({
    fetched_at: fetched, rates_vol: { date: rvDate, history: [{ date: rvDate }] }, ...extra,
  });
  const now = H.jst("2026-10-30 10:00"); // 米東部 10/29 21:00（夏時間）→ 10/29 の値が出ているはず
  assert.equal(trialTarget(null, now), T29);
  assert.equal(trialNeedsRefresh(null, now), true);
  assert.equal(trialNeedsRefresh({ fetched_at: "壊れた値" }, now), true);
  assert.equal(trialNeedsRefresh(base("2026-10-29T23:00:00+09:00", "2026-10-29"), now), false);  // 前の日に取ったが、値は最新
  assert.equal(trialNeedsRefresh(base("2026-10-29T23:00:00+09:00", "2026-10-28"), now), true);   // 10/29 が未取得
  assert.equal(trialNeedsRefresh(base("2026-10-30T09:30:00+09:00", "2026-10-28"), now), false);  // 60分たっていない
  assert.equal(trialNeedsRefresh(base("2026-10-30T08:30:00+09:00", "2026-10-28"), now), true);   // 10/29 の値が公表済みのはず
  assert.equal(trialNeedsRefresh(base("2026-10-30T08:30:00+09:00", "2026-10-29"), now), false);  // 最新
  assert.equal(trialNeedsRefresh(base("2026-10-30T08:30:00+09:00", "2026-10-29", { rates_vol: { error: "x" } }), now), true);  // 前回失敗
  assert.equal(trialNeedsRefresh(base("2026-10-30T09:30:00+09:00", "2026-10-29", { rates_vol: { error: "x" } }), now), false); // 失敗でも60分は待つ
  // 前回の値を残して失敗（last_error）。値が最新でも取り直す
  const kept = { rates_vol: { date: "2026-10-29", history: [{ date: "2026-10-29" }], last_error: "x" } };
  assert.equal(trialNeedsRefresh(base("2026-10-30T08:30:00+09:00", "2026-10-29", kept), now), true);
  assert.equal(trialNeedsRefresh(base("2026-10-30T08:30:00+09:00", "2026-10-29", { ...kept, attempts: 3, attempts_for: T29 }), now), false);
  // 回数：同じ日付で3回なら取らない。別の日付の3回は数えない。壊れた回数は1回とみなす
  assert.equal(trialNeedsRefresh(base("2026-10-30T08:30:00+09:00", "2026-10-28", { attempts: 3, attempts_for: T29 }), now), false);
  assert.equal(trialNeedsRefresh(base("2026-10-30T08:30:00+09:00", "2026-10-28", { attempts: 3, attempts_for: "us:2026-10-28" }), now), true);
  for (const bad of ["5", -1, 0, 2.5, null]) assert.equal(trialAttemptsSoFar({ attempts: bad, attempts_for: T29 }, T29), 1, String(bad));
  assert.equal(trialAttemptsSoFar({ attempts: 2, attempts_for: T29 }, "us:2026-10-30"), 0);
  // 週末：日曜の朝は、金曜（米国）の値が最新なので取らない。冬時間に入った火曜（米東部 月曜 18:30 ＝ 日本時間 8:30）から月曜の値を取りに行く
  assert.equal(trialNeedsRefresh(base("2026-10-31T09:00:00+09:00", "2026-10-30"), H.jst("2026-11-01 10:00")), false);
  assert.equal(trialNeedsRefresh(base("2026-11-02T09:00:00+09:00", "2026-10-30"), H.jst("2026-11-03 08:20")), false);
  assert.equal(trialNeedsRefresh(base("2026-11-02T09:00:00+09:00", "2026-10-30"), H.jst("2026-11-03 08:40")), true);
});

test("最新の値が古ければ警告する（7日より古いとき）。止めはしない", async () => {
  const dir = tmp();
  // 米国債の CSV が 10/20 で止まっているとする（10/30 の時点で10日前）
  // （待っている 10/29 の1つ前〈10/28〉より古いので、知らせの第2段階にもあたる：実行は赤、generation は警告）
  assert.equal(await go(dir, server({ ratesTo: "2026-10-20" }), "2026-10-30 10:00"), 1);
  const t = readRisk(dir).trial;
  assert.equal(t.rates_vol.date, "2026-10-20");
  assert.equal(t.rates_vol.stale, true);
  assert.match(t.warnings.join("\n"), /米国債の値動き：最新の値が 2026-10-20 で、7日より古くなっています/);
  assert.equal(readRisk(dir).generation.status, "warning");
  const out = [];
  await go(dir, server(), "2026-10-30 10:05", ["--check-fresh"], out);
  assert.match(out.join("\n"), /米国債の値動き 2026-10-20 順位[\d.]+%（古い）/);
  // 7日ちょうど（10/23）なら警告しない
  const dir2 = tmp();
  await go(dir2, server({ ratesTo: "2026-10-23" }), "2026-10-30 10:00");
  assert.ok(!readRisk(dir2).trial.rates_vol.stale);
});

// ---- 米国債の値動きが取れないときの知らせ（SPEC 10-3。2026-12-02 ユーザー決定：赤＋generation の警告、赤は取り切れない回だけ、2段階、
//      開くか決まらない日は記事側〈swing-flow の risk_self.py〉と合わせる）----

test("米国債市場の前の営業日（previousBondDay）：休場は飛ばし、開くか決まらない日はそのまま（risk_self.py の previous_bond_day と同じ）", () => {
  assert.equal(previousBondDay("2026-12-01"), "2026-11-30");
  assert.equal(previousBondDay("2026-11-30"), "2026-11-27"); // 週末を飛ばす
  assert.equal(previousBondDay("2026-11-27"), "2026-11-25"); // 感謝祭（11/26）を飛ばす
  assert.equal(previousBondDay("2026-10-13"), "2026-10-09"); // コロンブス・デー（10/12。株式市場は開く）を飛ばす
  assert.equal(previousBondDay("2027-03-29"), "2027-03-26"); // 聖金曜（開くか決まらない日）はそのまま返す
});

test("知らせの判定（ratesVolAlert）：第1段階は待っている日の値が取り直しを使い切っても無いとき。第2段階は値が無い・2営業日以上古いとき（回数を待たない）", () => {
  const now = H.jst("2026-12-02 10:00"); // 米東部 12/01 20:00（冬時間）→ 待っている米国の日付は 12/01
  const tr = (date, extra = {}, rvExtra = {}) => ({
    fetched_at: "2026-12-02T10:00:00+09:00", attempts: 1, attempts_for: "us:2026-12-01",
    rates_vol: { date, history: [{ date }], ...rvExtra }, ...extra,
  });
  assert.equal(ratesVolAlert(tr("2026-12-01"), now), null);
  assert.equal(ratesVolAlert(tr("2026-11-30"), now), null);                  // 1日遅れ・1回目：まだ知らせない
  assert.equal(ratesVolAlert(tr("2026-11-30", { attempts: 2 }), now), null);
  const a1 = ratesVolAlert(tr("2026-11-30", { attempts: 3 }, { last_error: "米国債の値動き：HTTP 404" }), now);
  assert.equal(a1.stage, 1);
  assert.equal(a1.message, "米国債の値動き：待っている米国 2026-12-01 の値が、3回取りに行っても入っていません（最新は 2026-11-30。直近の取得は失敗）。記事（swing-flow）は --use-latest を付けると 2026-11-30 の値を使います。Risk Metrics を手動で実行して確かめてください");
  assert.match(ratesVolAlert(tr("2026-11-30", { attempts: 4 }), now).message, /4回取りに行っても入っていません（最新は 2026-11-30。取得はできたが、その日の行が無い）/);
  assert.equal(ratesVolAlert(tr("2026-11-30", { attempts: 3, attempts_for: "us:2026-11-30" }), now), null); // 別の日付の回数は数えない
  // 第2段階：待っている 12/01 の1つ前（11/30）より古い → 1回目から
  const a2 = ratesVolAlert(tr("2026-11-27"), now);
  assert.equal(a2.stage, 2);
  assert.match(a2.message, /^米国債の値動き：値が 2026-11-27 分までで、待っている米国 2026-12-01 の値も、記事が --use-latest で使える 2026-11-30 の値もありません/);
  assert.equal(ratesVolAlert({ rates_vol: { error: "米国債の値動き：HTTP 404 (treasury:csv:2026)" } }, now).stage, 2);
  assert.match(ratesVolAlert({ rates_vol: { error: "米国債の値動き：HTTP 404 (treasury:csv:2026)" } }, now).message, /^米国債の値動き：値がありません（HTTP 404 \(treasury:csv:2026\)）/);
  assert.equal(ratesVolAlert(null, now).stage, 2);
  assert.equal(ratesVolAlert({ rates_vol: {} }, now).stage, 2);
  // error があれば、日付が最新でも値が無い扱い（記事側は error だけで止まる）
  assert.equal(ratesVolAlert(tr("2026-12-01", {}, { error: "米国債の値動き：x" }), now).stage, 2);
  // 待っている日付を決められない（jst:）とき：日本時間の日付ごとの回数を使い切っても失敗しているときだけ
  const J = "jst:2026-12-02";
  const tj = (attempts, rvExtra) => ({ fetched_at: "2026-12-02T10:00:00+09:00", attempts, attempts_for: J, rates_vol: { date: "2026-11-30", ...rvExtra } });
  assert.equal(ratesVolAlert(tj(3, { last_error: "x" }), now, J).stage, 1);
  assert.equal(ratesVolAlert(tj(3, {}), now, J), null);
  assert.equal(ratesVolAlert(tj(2, { last_error: "x" }), now, J), null);
});

test("知らせの判定：開くか決まらない日（2027-03-26 聖金曜）は記事側と合わせる。公表の1時間後より後に取りに行って失敗も無ければ、休場とみなして知らせない", () => {
  // 2027-03-27 09:50 JST＝米東部 3/26 20:50（夏時間）。待っている日付は 3/26（公表の時刻 18:30 から24時間は待つ）
  const now = H.jst("2027-03-27 09:50");
  const tr = (date, fetchedAt, rvExtra = {}) => ({
    fetched_at: fetchedAt, attempts: 3, attempts_for: "us:2027-03-26",
    rates_vol: { date, history: [{ date }], ...rvExtra },
  });
  assert.equal(trialTarget(tr("2027-03-25", "2027-03-27T09:40:00+09:00"), now), "us:2027-03-26");
  // 3回目が 08:30 JST（米東部 3/26 19:30＝公表の1時間後）より後で、失敗も無い → 休場とみなす
  assert.equal(ratesVolAlert(tr("2027-03-25", "2027-03-27T09:40:00+09:00"), now), null);
  assert.equal(ratesVolAlert(tr("2027-03-25", "2027-03-27T08:30:00+09:00"), now), null);
  // 公表の1時間後より前の取得・直近の取得が失敗・値がさらに古い → 知らせる
  assert.equal(ratesVolAlert(tr("2027-03-25", "2027-03-27T08:29:00+09:00"), now).stage, 1);
  assert.equal(ratesVolAlert(tr("2027-03-25", "2027-03-27T09:40:00+09:00", { last_error: "x" }), now).stage, 1);
  assert.equal(ratesVolAlert(tr("2027-03-24", "2027-03-27T09:40:00+09:00"), now).stage, 2);
  // 翌週の月曜（3/29）を待つとき：1つ前の 3/26 が値の無い不確かな日なら、記事は 3/25 まで使える（第2段階にしない）
  const mon = H.jst("2027-03-30 09:00");
  const trm = (date) => ({ fetched_at: "2027-03-30T09:00:00+09:00", attempts: 1, attempts_for: "us:2027-03-29", rates_vol: { date, history: [{ date }] } });
  assert.equal(ratesVolAlert(trm("2027-03-25"), mon), null);
  assert.equal(ratesVolAlert(trm("2027-03-24"), mon).stage, 2);
});

test("12/2 の再現：待っている 12/01 の値が404で取れない。3回目（取り直しを使い切った実行）だけ赤くし、generation の警告は値が入るまで残す。その後の手動の実行で取れなければ赤、取れれば消える", async () => {
  const dir = tmp();
  // 12/01 10:00：11/30 の値まで入っている
  assert.equal(await go(dir, server({ to: "2026-11-30" }), "2026-12-01 10:00"), 0);
  assert.equal(readRisk(dir).trial.rates_vol.date, "2026-11-30");
  const fail = () => server({ to: "2026-12-01", fail: { "daily-treasury-rate-archives/": 404 } });
  const step = async (now, argv, code) => {
    const logs = [];
    assert.equal(await go(dir, fail(), now, argv, logs), code, now);
    return logs;
  };
  await step("2026-12-02 08:35", ["--if-stale"], 0); // 1回目：失敗（前回の値を残して last_error）。まだ知らせない
  assert.equal(readRisk(dir).generation.status, "ok");
  await step("2026-12-02 09:40", ["--if-stale"], 0); // 2回目
  const third = await step("2026-12-02 10:45", ["--if-stale"], 1); // 3回目：取り直しを使い切った → 赤
  assert.ok(third.some((m) => m.startsWith("::error title=米国債の値動き（記事に使用）::米国債の値動き：待っている米国 2026-12-01 の値が、3回取りに行っても入っていません")));
  const r = readRisk(dir);
  assert.equal(r.generation.status, "warning");
  assert.deepEqual(r.generation.errors, []);
  assert.equal(r.trial.rates_vol.date, "2026-11-30");
  // その後の --if-stale の起動は取りに行かない → 赤くしない。risk.json も書き換えない（警告は残る）
  const before = fs.readFileSync(path.join(dir, "risk.json"), "utf8");
  for (const t of ["2026-12-02 11:00", "2026-12-02 11:15", "2026-12-02 12:30"]) await step(t, ["--if-stale"], 0);
  assert.equal(fs.readFileSync(path.join(dir, "risk.json"), "utf8"), before);
  // 手動の実行で、まだ取れない → 赤
  await step("2026-12-02 11:30", [], 1);
  // 直った後の手動の実行で取れる → 緑。知らせは消える
  assert.equal(await go(dir, server({ to: "2026-12-01" }), "2026-12-02 12:49"), 0);
  const ok = readRisk(dir);
  assert.equal(ok.trial.rates_vol.date, "2026-12-01");
  assert.equal(ok.generation.status, "ok");
  assert.deepEqual(ok.generation.warnings, []);
});

test("値が2営業日以上古いとき（第2段階）は、取り直しを待たずに1回目の取得から赤くする", async () => {
  const dir = tmp();
  assert.equal(await go(dir, server({ to: "2026-11-27" }), "2026-11-30 07:00"), 0); // 11/27 まで
  // 12/02 08:35：待っているのは 12/01。値は 11/27（1つ前の 11/30 より古い）
  const logs = [];
  assert.equal(await go(dir, server({ to: "2026-12-01", fail: { "daily-treasury-rate-archives/": 404 } }), "2026-12-02 08:35", ["--if-stale"], logs), 1);
  assert.equal(readRisk(dir).trial.attempts, 1);
  assert.ok(logs.some((m) => /^::error title=米国債の値動き（記事に使用）::米国債の値動き：値が 2026-11-27 分までで/.test(m)));
  assert.equal(readRisk(dir).generation.status, "warning");
});

test("知らせが risk.json の状態と合っていなければ、取りに行かなくても作り直す（以前の版が書いた risk.json・古い知らせが残ったとき）", async () => {
  // (a) 知らせるべき状態なのに generation.warnings に無い（この変更の前の版が書いた risk.json）→ 作り直して足す。取りに行かないので赤くしない
  const dir = tmp();
  assert.equal(await go(dir, server({ to: "2026-10-29", ratesTo: "2026-10-28" }), "2026-10-30 08:00"), 0);
  const p = path.join(dir, "risk.json");
  const doc = JSON.parse(fs.readFileSync(p, "utf8"));
  Object.assign(doc.trial, { attempts: 3, attempts_for: "us:2026-10-29", fetched_at: "2026-10-30T09:50:00+09:00" });
  doc.generation = { ...doc.generation, status: "ok", warnings: [] };
  fs.writeFileSync(p, JSON.stringify(doc, null, 2) + "\n");
  const srv = server({ to: "2026-10-29", ratesTo: "2026-10-28" });
  assert.equal(await go(dir, srv, "2026-10-30 10:00", ["--if-stale"]), 0);
  assert.equal(srv.n("daily-treasury-rate-archives/"), 0);
  assert.equal(srv.n("cdn-api.cboe.com"), 0);
  assert.match(readRisk(dir).generation.warnings.join("\n"), /^米国債の値動き：待っている米国 2026-10-29 の値が、3回取りに行っても入っていません/m);
  // (b) 状態は知らせるほどではないのに、古い知らせが残っている → 作り直して消す
  const doc2 = JSON.parse(fs.readFileSync(p, "utf8"));
  doc2.trial.rates_vol.date = "2026-10-29"; doc2.trial.rates_vol.history.push({ date: "2026-10-29", value: 5, rank_pct: 50 });
  fs.writeFileSync(p, JSON.stringify(doc2, null, 2) + "\n");
  const srv2 = server();
  assert.equal(await go(dir, srv2, "2026-10-30 10:30", ["--if-stale"]), 0);
  assert.equal(srv2.n("daily-treasury-rate-archives/"), 0);
  assert.equal(readRisk(dir).generation.status, "ok");
  assert.deepEqual(readRisk(dir).generation.warnings, []);
  // (c) 合っていれば、これまでどおりスキップ（書き換えない）
  const before = fs.readFileSync(p, "utf8");
  assert.equal(await go(dir, server(), "2026-10-30 10:45", ["--if-stale"]), 0);
  assert.equal(fs.readFileSync(p, "utf8"), before);
});

test("知らせの判定：開くか決まらない日の後の月曜の記事（2027-03-29）。こちらの取得は24時間で前の営業日へ移るが、知らせは記事側と同じく 3/26 を待つ", () => {
  const now = H.jst("2027-03-29 09:00"); // 米東部 3/28（日）20:00。記事側の待つ日付は previous_bond_day(3/29)＝3/26
  const tr = (date, fetchedAt, extra = {}, rvExtra = {}) => ({
    fetched_at: fetchedAt, attempts: 1, attempts_for: "us:2027-03-25", rates_vol: { date, history: [{ date }], ...rvExtra }, ...extra,
  });
  const t0 = tr("2027-03-25", "2027-03-29T08:00:00+09:00");
  assert.equal(trialTarget(t0, now), "us:2027-03-25");                           // 取りに行く区切り（24時間で移る）
  assert.equal(trialTarget(t0, now, { keepUncertain: true }), "us:2027-03-26"); // 知らせが待つ日付（記事側と同じ）
  // 公表の1時間後より後に取りに行っていて、失敗も無く、値が 3/25 → 休場とみなす（記事側も同じ）
  assert.equal(ratesVolAlert(t0, now), null);
  // 直近の取得が失敗：記事は休場とみなさない（終了コード3、--use-latest で 3/25）→ 第1段階（取り直しは使い切ったとみなす）
  const a = ratesVolAlert(tr("2027-03-25", "2027-03-29T08:00:00+09:00", {}, { last_error: "x" }), now);
  assert.equal(a.stage, 1);
  assert.equal(a.message, "米国債の値動き：待っている米国 2027-03-26（開くか前もって決まらない日）の値が、公表の時刻から24時間たっても入っていません（最新は 2027-03-25。直近の取得は失敗）。記事（swing-flow）は休場とみなさず、--use-latest を付けると 2027-03-25 の値を使います。Risk Metrics を手動で実行して確かめてください");
  // 公表の1時間後より前にしか取りに行っていない（記事も休場とみなさない）→ 第1段階
  assert.equal(ratesVolAlert(tr("2027-03-25", "2027-03-27T07:00:00+09:00", { attempts_for: "us:2027-03-26" }), now).stage, 1);
  // 値が 3/24：記事は --use-latest でも作れない → 第2段階
  assert.equal(ratesVolAlert(tr("2027-03-24", "2027-03-29T08:00:00+09:00"), now).stage, 2);
  // 日曜の朝（24時間を過ぎた後）も同じ
  assert.equal(ratesVolAlert(tr("2027-03-25", "2027-03-28T08:00:00+09:00", {}, { last_error: "x" }), H.jst("2027-03-28 08:00")).stage, 1);
});

test("開くか決まらない日の取得の失敗が土曜から月曜まで続く：土曜は3回目で赤。月曜も、取りに行って失敗すれば赤のまま知らせを残し、取れれば（休場だった）消える", async () => {
  const dir = tmp();
  assert.equal(await go(dir, server({ to: "2027-03-25" }), "2027-03-26 09:00"), 0); // 木曜 3/25 まで
  const fail = () => server({ to: "2027-03-25", fail: { "daily-treasury-rate-archives/": 404 } });
  // 土曜 3/27（米東部 3/26 18:30＝日本時間 07:30 から 3/26 を待つ）
  assert.equal(await go(dir, fail(), "2027-03-27 07:40", ["--if-stale"]), 0);
  assert.equal(await go(dir, fail(), "2027-03-27 08:45", ["--if-stale"]), 0);
  assert.equal(await go(dir, fail(), "2027-03-27 09:50", ["--if-stale"]), 1);
  assert.match(readRisk(dir).generation.warnings.join("\n"), /待っている米国 2027-03-26 の値が、3回取りに行っても入っていません/);
  // 月曜 3/29 07:00：取りに行く区切りは 3/25 に移り、失敗が残っているので取りに行く。まだ失敗 → 赤、知らせは残る
  const logs = [];
  assert.equal(await go(dir, fail(), "2027-03-29 07:00", ["--if-stale"], logs), 1);
  assert.equal(readRisk(dir).trial.attempts_for, "us:2027-03-25");
  assert.match(readRisk(dir).generation.warnings.join("\n"), /待っている米国 2027-03-26（開くか前もって決まらない日）の値が、公表の時刻から24時間たっても入っていません/);
  // 直って、3/25 までの行が取れた（3/26 は休場だった）→ 記事側も休場とみなすので、知らせは消える
  assert.equal(await go(dir, server({ to: "2027-03-25" }), "2027-03-29 08:10"), 0);
  assert.equal(readRisk(dir).generation.status, "ok");
  assert.deepEqual(readRisk(dir).generation.warnings, []);
});

test("取り直しを使い切った後に VIX だけを取りに行く起動（米国債は取りに行かない）は、知らせが残っていても赤くしない", async () => {
  const dir = tmp();
  assert.equal(await go(dir, server({ to: "2026-11-30" }), "2026-12-01 12:00"), 0);
  // VIX は 11/30 のまま（12/01 の値は Cboe がまだ出していない）、米国債は404
  const pending = () => server({ to: "2026-11-30", fail: { "daily-treasury-rate-archives/": 404 } });
  for (const [t, code] of [["2026-12-02 08:35", 0], ["2026-12-02 09:35", 0], ["2026-12-02 10:35", 1]]) {
    assert.equal(await go(dir, pending(), t, ["--if-stale"]), code, t);
  }
  // 10:40：VIX を取りに行く（まだ 11/30）が、米国債は上限に達したので取りに行かない → 緑
  const s1 = pending();
  assert.equal(await go(dir, s1, "2026-12-02 10:40", ["--if-stale"]), 0);
  assert.equal(s1.n("cdn-api.cboe.com"), 1);
  assert.equal(s1.n("daily-treasury-rate-archives/"), 0);
  // 10:45：VIX の 12/01 が出て、risk.json を作り直す → 緑。知らせは残る
  const s2 = server({ to: "2026-12-01", ratesTo: "2026-11-30" });
  assert.equal(await go(dir, s2, "2026-12-02 10:45", ["--if-stale"]), 0);
  assert.equal(s2.n("daily-treasury-rate-archives/"), 0);
  assert.equal(readRisk(dir).vix.date, "2026-12-01");
  assert.match(readRisk(dir).generation.warnings.join("\n"), /待っている米国 2026-12-01 の値が、3回取りに行っても入っていません/);
});

test("待つ日付が進むと、取りに行かなくても知らせの文を今の状態に直す（第1段階 → 第2段階）", async () => {
  const dir = tmp();
  assert.equal(await go(dir, server({ to: "2026-11-30" }), "2026-12-01 10:00"), 0);
  const fail = (to) => server({ to, ratesTo: "2026-11-30", fail: { "daily-treasury-rate-archives/": 404 } });
  for (const [t, code] of [["2026-12-02 08:35", 0], ["2026-12-02 09:40", 0], ["2026-12-02 10:45", 1]]) {
    assert.equal(await go(dir, fail("2026-12-01"), t, ["--if-stale"]), code, t);
  }
  // 12/03 08:00（米東部 12/02 18:00。まだ 12/01 を待つ）の手動の実行：まだ取れない → 赤（4回目）
  assert.equal(await go(dir, fail("2026-12-02"), "2026-12-03 08:00"), 1);
  assert.match(readRisk(dir).generation.warnings.join("\n"), /待っている米国 2026-12-01 の値が、4回取りに行っても入っていません/);
  // 08:35：待つ日付が 12/02 に進んだ。前の取得から60分たっていないので取りに行かないが、知らせは第2段階の文に直す（赤くしない）
  const srv = fail("2026-12-02");
  assert.equal(await go(dir, srv, "2026-12-03 08:35", ["--if-stale"]), 0);
  assert.equal(srv.n("daily-treasury-rate-archives/"), 0);
  assert.equal(srv.n("cdn-api.cboe.com"), 0);
  const w = readRisk(dir).generation.warnings.join("\n");
  assert.match(w, /^米国債の値動き：値が 2026-11-30 分までで、待っている米国 2026-12-02 の値も、記事が --use-latest で使える 2026-12-01 の値もありません/m);
  assert.ok(!/4回取りに行っても/.test(w));
});

test("trial.note が今の文でなければ（この変更の前の版が書いた risk.json）、取りに行かずに作り直して直す", async () => {
  const dir = tmp();
  assert.equal(await go(dir, server(), "2026-10-30 10:00"), 0);
  const p = path.join(dir, "risk.json"), doc = JSON.parse(fs.readFileSync(p, "utf8"));
  doc.trial.note = "試し運転（記事にはまだ使わない）。MOVE の代わりの候補を、GPT経由の値と比べるために計算している。";
  fs.writeFileSync(p, JSON.stringify(doc, null, 2) + "\n");
  const srv = server();
  assert.equal(await go(dir, srv, "2026-10-30 10:30", ["--if-stale"]), 0);
  assert.equal(srv.n("daily-treasury-rate-archives/"), 0);
  assert.equal(srv.n("cdn-api.cboe.com"), 0);
  const t = readRisk(dir).trial;
  assert.match(t.note, /swing-flow の記事が 2026-11-06 から使っている/);
  assert.equal(t.fetched_at, doc.trial.fetched_at); // 取りに行っていない
  // 直した後は、これまでどおりスキップ
  const before = fs.readFileSync(p, "utf8");
  assert.equal(await go(dir, server(), "2026-10-30 10:45", ["--if-stale"]), 0);
  assert.equal(fs.readFileSync(p, "utf8"), before);
});
