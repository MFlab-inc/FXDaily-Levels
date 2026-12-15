"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const T = require("../us2y-treasury");
const ratesParse = require("../../rates/lib/parse");

const ROOT = path.join(__dirname, "..", "..");
const HEAD = 'Date,"1 Mo","1.5 Month","2 Mo","3 Mo","4 Mo","6 Mo","1 Yr","2 Yr","3 Yr","5 Yr","7 Yr","10 Yr","20 Yr","30 Yr"';
// 2 Yr 以外の列は何でもよい（読み取りは列名で探す）
const row = (d, two) => `${d},4.06,4.12,4.13,4.21,4.26,4.28,4.46,${two},4.88,5.03,5.15,5.27,5.68,5.64`;
const csv = (...rows) => [HEAD, ...rows].join("\n") + "\n";
const at = (iso) => new Date(iso);

// getText の代わり。URL ごとに本文（文字列）か、投げるエラーを返し、呼ばれた URL を覚える
const server = (files) => {
  const calls = [];
  const getText = async (url) => {
    calls.push(url);
    if (!(url in files)) throw new Error(`HTTP 404 (${url})`);
    const v = files[url];
    if (v instanceof Error) throw v;
    return v;
  };
  return { getText, calls };
};
const U = (y) => T.csvUrl(y);

test("ふつうの日: 今年のCSVの最新2行から、値・前日値・変化・変化率を出す。取得先は財務省の今年のCSV1つだけで、FREDは呼ばない", async () => {
  const s = server({ [U(2026)]: csv(row("12/14/2026", "4.72"), row("12/12/2026", "4.79"), row("12/11/2026", "4.80")) });
  const r = await T.fetchTreasuryUS2Y({ getText: s.getText, now: at("2026-12-15T09:50:00+09:00") });
  assert.deepEqual(r, { label: "米2年債利回り", value: 4.72, prev: 4.79, change: -0.07, changePct: -1.46, source: "treasury:2Yr(前営業日値)" });
  assert.deepEqual(s.calls, [U(2026)]);
  assert.ok(s.calls.every((u) => !/fred|stlouisfed/i.test(u)));
  assert.match(s.calls[0], /^https:\/\/home\.treasury\.gov\/.+par-yield-curve-rates-2026\.csv$/);
});

test("最新の行の2年が空欄（N/A）なら、値のある最後の2行を使う。並びは新しい順でも古い順でもよい", async () => {
  const s = server({ [U(2026)]: csv(row("12/15/2026", "N/A"), row("12/14/2026", "4.72"), row("12/12/2026", ""), row("12/11/2026", "4.80")) });
  const r = await T.fetchTreasuryUS2Y({ getText: s.getText, now: at("2026-12-16T09:00:00+09:00") });
  assert.equal(r.value, 4.72);
  assert.equal(r.prev, 4.8);
  assert.equal(r.change, -0.08);
  const old = server({ [U(2026)]: csv(row("12/11/2026", "4.80"), row("12/14/2026", "4.72")) });
  assert.equal((await T.fetchTreasuryUS2Y({ getText: old.getText, now: at("2026-12-16T09:00:00+09:00") })).prev, 4.8);
});

test("年初（米東部の1月）: 今年の行が0本（本文が空のHTTP 200）なら、前の年の最後の2行を使う", async () => {
  const s = server({ [U(2027)]: "", [U(2026)]: csv(row("12/31/2026", "4.50"), row("12/30/2026", "4.40")) });
  const r = await T.fetchTreasuryUS2Y({ getText: s.getText, now: at("2027-01-04T09:00:00+09:00") });
  assert.deepEqual([r.value, r.prev, r.change], [4.5, 4.4, 0.1]);
  assert.deepEqual(s.calls, [U(2027), U(2026)]);
});

test("年初: 今年の行が1本だけなら、前の年の最後と合わせる（前日値は前の年の最終日）", async () => {
  const s = server({ [U(2027)]: csv(row("01/04/2027", "4.60")), [U(2026)]: csv(row("12/31/2026", "4.50"), row("12/30/2026", "4.40")) });
  const r = await T.fetchTreasuryUS2Y({ getText: s.getText, now: at("2027-01-05T09:00:00+09:00") });
  assert.deepEqual([r.value, r.prev], [4.6, 4.5]);
});

test("年初: 今年のファイルがまだ無い（HTTP 404）のは、米東部の1月だけ前の年で続ける。1月以外の404は、前の年のファイルがあっても失敗", async () => {
  const jan = server({ [U(2026)]: csv(row("12/31/2026", "4.50"), row("12/30/2026", "4.40")) }); // 2027 は 404
  assert.equal((await T.fetchTreasuryUS2Y({ getText: jan.getText, now: at("2027-01-03T10:00:00+09:00") })).value, 4.5);
  const jun = server({ [U(2025)]: csv(row("12/31/2025", "3.50"), row("12/30/2025", "3.45")) }); // 2026 は 404
  await assert.rejects(T.fetchTreasuryUS2Y({ getText: jun.getText, now: at("2026-06-10T09:00:00+09:00") }), /HTTP 404/);
  assert.deepEqual(jun.calls, [U(2026)]); // 前の年は取りに行かない
});

test("1月以外で、今年のCSVが空・ヘッダのみ・2年が全部N/Aのときは、前の年の12月の値で埋めず失敗する（半年前の値を『最新』として出さない）", async () => {
  for (const body of ["", HEAD + "\n", csv(row("06/09/2026", "N/A"), row("06/08/2026", ""))]) {
    const s = server({ [U(2026)]: body, [U(2025)]: csv(row("12/31/2025", "3.50"), row("12/30/2025", "3.45")) });
    await assert.rejects(T.fetchTreasuryUS2Y({ getText: s.getText, now: at("2026-06-10T09:00:00+09:00") }), /データ不足/);
    assert.deepEqual(s.calls, [U(2026)]);
  }
});

test("最新の行が米東部の今日から10日より古ければ失敗する（10日ちょうどは通す）", async () => {
  const now = at("2026-12-15T09:00:00+09:00"); // 米東部は 12/14
  const ok = server({ [U(2026)]: csv(row("12/04/2026", "4.72"), row("12/03/2026", "4.70")) });
  assert.equal((await T.fetchTreasuryUS2Y({ getText: ok.getText, now })).value, 4.72);
  const old = server({ [U(2026)]: csv(row("12/03/2026", "4.72"), row("12/02/2026", "4.70")) });
  await assert.rejects(T.fetchTreasuryUS2Y({ getText: old.getText, now }), /古すぎます/);
  assert.equal(T.MAX_AGE_DAYS, 10);
});

test("1月でも、今年のファイルの取得が404以外（403・500・タイムアウト）で失敗したら、握りつぶさず失敗する（遮断を前の年末の値で隠さない）", async () => {
  for (const err of [new Error("HTTP 403 (treasury:2027)"), new Error("HTTP 500 (treasury:2027)"), new Error("The operation was aborted due to timeout")]) {
    const s = server({ [U(2027)]: err, [U(2026)]: csv(row("12/31/2026", "4.50"), row("12/30/2026", "4.40")) });
    await assert.rejects(T.fetchTreasuryUS2Y({ getText: s.getText, now: at("2027-01-04T09:00:00+09:00") }), (e) => e.message.includes(err.message));
    assert.deepEqual(s.calls, [U(2027)]);
  }
});

test("失敗の文言は『財務省: 』で始まる（Yahoo の失敗は握りつぶすので、ダッシュボードの『US2Y: …』がどの取得先の失敗か分かる）。元の文言は残る", async () => {
  const s = server({ [U(2026)]: new Error("The operation was aborted due to timeout") });
  await assert.rejects(T.fetchTreasuryUS2Y({ getText: s.getText, now: at("2026-12-15T09:00:00+09:00") }), /^Error: 財務省: The operation was aborted due to timeout$/);
});

test("日本時間で年が変わっても、米東部の年が変わるまでは前の年のファイルを見る（rates/run-daily.js と同じ）。年・月・日は米東部で、DST でも狂わない", () => {
  assert.equal(T.etYear(at("2027-01-01T09:00:00+09:00")), 2026); // 米東部は 12/31 19:00
  assert.equal(T.etYear(at("2027-01-01T14:00:00+09:00")), 2027); // 米東部は 1/1 00:00
  assert.equal(T.etYear(at("2026-12-31T13:59:00+09:00")), 2026);
  const ymd = (iso) => { const p = T.etParts(at(iso)); return [p.year, p.month, p.day, p.iso].join(" "); };
  assert.equal(ymd("2027-01-01T04:59:59Z"), "2026 12 31 2026-12-31");
  assert.equal(ymd("2027-01-01T05:00:00Z"), "2027 1 1 2027-01-01");
  assert.equal(ymd("2027-02-01T04:59:59Z"), "2027 1 31 2027-01-31"); // まだ1月（米東部）
  assert.equal(ymd("2027-02-01T05:00:00Z"), "2027 2 1 2027-02-01");
  assert.equal(ymd("2026-03-08T06:59:59Z"), "2026 3 8 2026-03-08"); // 夏時間への切り替え（米東部 03/08 01:59:59）
  assert.equal(ymd("2026-11-01T05:30:00Z"), "2026 11 1 2026-11-01");
});

test("1月の判定は米東部の月: 米東部 2/1 00:00 より前（日本時間 2/1 13:59 まで）は、今年が空なら前の年で続ける。それ以降は続けない", async () => {
  const files = { [U(2027)]: "", [U(2026)]: csv(row("12/31/2026", "4.50"), row("12/30/2026", "4.40")) };
  // 米東部 1/31 23:59:59 → 前の年で続ける（ただし最新が12/31で31日前なので古すぎで失敗する。1月の扱いに入ったこと＝前の年を取りに行ったことを確かめる）
  const a = server(files);
  await assert.rejects(T.fetchTreasuryUS2Y({ getText: a.getText, now: at("2027-02-01T04:59:59Z") }), /古すぎます/);
  assert.deepEqual(a.calls, [U(2027), U(2026)]);
  // 米東部 2/1 00:00 → 1月ではないので前の年は取りに行かず、データ不足で失敗
  const b = server(files);
  await assert.rejects(T.fetchTreasuryUS2Y({ getText: b.getText, now: at("2027-02-01T05:00:00Z") }), /データ不足/);
  assert.deepEqual(b.calls, [U(2027)]);
});

test("形式が変わったときは、黙って捨てずに失敗する（列名・日付・値）", async () => {
  const bad = (text) => T.fetchTreasuryUS2Y({ getText: async () => text, now: at("2026-12-15T09:00:00+09:00") });
  await assert.rejects(bad('Date,"1 Mo","10 Yr"\n12/14/2026,4.0,5.0\n'), /列名に Date または 2 Yr がありません/);
  await assert.rejects(bad(csv(row("02/30/2026", "4.72"), row("12/12/2026", "4.79"))), /日付/); // 実在しない日付
  await assert.rejects(bad(csv(row("13/14/2026", "4.72"), row("12/12/2026", "4.79"))), /日付/);
  await assert.rejects(bad(csv(row("2026-12-14", "4.72"), row("12/12/2026", "4.79"))), /日付/);
  await assert.rejects(bad(csv(row("12/14/2026", "abc"), row("12/12/2026", "4.79"))), /値が読めません/);
});

test("列名の引用符の内側に空白があっても読める（rates/lib/parse.js と同じ）", () => {
  const text = 'Date," 2 Yr "\n12/14/2026,4.72\n';
  assert.deepEqual(T.parseCsv(text), [{ date: "2026-12-14", value: 4.72 }]);
  assert.deepEqual(ratesParse.parseTreasuryCsv(text).map((r) => [r.date, r.milli]), [["2026-12-14", 4720]]);
});

test("データ不足・妥当範囲外は失敗する（前の年も足りないとき／0.05%未満・20%以上）", async () => {
  const one = server({ [U(2027)]: csv(row("01/04/2027", "4.72")), [U(2026)]: "" });
  await assert.rejects(T.fetchTreasuryUS2Y({ getText: one.getText, now: at("2027-01-05T09:00:00+09:00") }), /データ不足/);
  const range = server({ [U(2026)]: csv(row("12/14/2026", "47.2"), row("12/12/2026", "4.79")) });
  await assert.rejects(T.fetchTreasuryUS2Y({ getText: range.getText, now: at("2026-12-15T09:00:00+09:00") }), /妥当範囲外/);
});

test("HTTPの失敗（タイムアウトなど）はそのまま投げる。呼び出し側の fetchUS2Y が『取得失敗』として記録する", async () => {
  const s = server({ [U(2026)]: new Error("The operation was aborted due to timeout") });
  await assert.rejects(T.fetchTreasuryUS2Y({ getText: s.getText, now: at("2026-12-15T09:00:00+09:00") }), /aborted due to timeout/);
});

test("rates/lib/parse.js（rates/ が毎日使っている読み取り）と、同じCSVから同じ日付・値を読む（形式のずれに気づく）", () => {
  for (const f of ["ust-2026-tail.csv", "ust-archive-2026-head.csv"]) {
    const text = fs.readFileSync(path.join(ROOT, "rates", "test", "fixtures", f), "utf8");
    const mine = T.parseCsv(text).map((r) => [r.date, r.value === null ? null : Math.round(r.value * 1000)]);
    const theirs = ratesParse.parseTreasuryCsv(text).map((r) => [r.date, r.milli]);
    assert.deepEqual(mine, theirs, f);
    assert.ok(mine.length >= 3);
  }
  // 実際のCSV（10/6 の2年は 4.79、前営業日 10/5 は 4.84）
  const real = fs.readFileSync(path.join(ROOT, "rates", "test", "fixtures", "ust-2026-tail.csv"), "utf8");
  const [p, c] = T.lastTwo(T.parseCsv(real).filter((r) => r.date <= "2026-10-06"));
  assert.deepEqual([p.date, p.value, c.date, c.value], ["2026-10-05", 4.84, "2026-10-06", 4.79]);
});

test("fetch.js と intraday.js は、FRED を使わず、財務省の取得（lib/us2y-treasury.js）を使う。複製した一時フォルダでも読み込める", () => {
  for (const f of ["fetch.js", "intraday.js"]) {
    const src = fs.readFileSync(path.join(ROOT, f), "utf8");
    assert.ok(!/stlouisfed|fredgraph|DGS2/i.test(src.replace(/(^|\s)\/\/.*$/gm, "")), `${f} に FRED の取得が残っている`); // 行コメントだけ除く（https:// の // は残す）
    assert.match(src, /require\("\.\/lib\/us2y-treasury"\)/, f);
    assert.match(src, /fetchTreasuryUS2Y\(/, f);
  }
  // lib/us2y-treasury.js は rates/ など他のフォルダを読まない（intraday.js を複製した試験の一時フォルダで動かすため）
  const lib = fs.readFileSync(path.join(ROOT, "lib", "us2y-treasury.js"), "utf8");
  assert.deepEqual([...lib.matchAll(/require\(([^)]*)\)/g)].map((m) => m[1]), []);
});
