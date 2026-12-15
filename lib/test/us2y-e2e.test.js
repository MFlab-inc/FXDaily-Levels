"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const { tmpRoot } = require("./helpers");

/**
 * intraday.js を一時フォルダに複製して実際に動かし、US2Y が data/intraday.json にどう入るかを確かめる（外部へは接続しない。fetch は差し替え）。
 * 2026-12-14 14:23 JST から FRED が毎回タイムアウトして US2Y が『取得失敗』になった件の再発防止:
 * Yahoo 2YY=F が取れなくても、財務省の 2 Yr で埋まる。FRED は呼ばない。
 */
const STUB = path.join(__dirname, "fixtures", "stub-us2y-fetch.js");
const CLOCK = path.join(__dirname, "fixtures", "fake-clock.js");
const MIN = 60000;
const NOW = Date.parse("2026-10-13T12:00:00+09:00"); // 米東部は 10/12 23:00
const HEAD = 'Date,"1 Mo","2 Yr","10 Yr"';
const CSV = [HEAD, "10/12/2026,4.0,4.72,5.0", "10/09/2026,4.0,4.65,5.0", "10/08/2026,4.0,4.60,5.0"].join("\n") + "\n"; // 米東部の今日 10/12（月）。最新は 10/12 でも 10/09 でもよい

const runIntraday = (env) => {
  const t = { ...tmpRoot(NOW, { intradayAge: 20 * MIN, h1Age: 20 * MIN, ctxAge: 20 * MIN }), nowMs: NOW };
  try {
    const log = path.join(t.root, "fetch.log");
    const csvFile = path.join(t.root, "treasury.csv");
    fs.writeFileSync(csvFile, CSV);
    const r = spawnSync(process.execPath, ["--require", CLOCK, "--require", STUB, path.join(t.root, "intraday.js"), "--force"], {
      cwd: t.root, encoding: "utf8", timeout: 90000,
      env: { PATH: process.env.PATH, TWELVE_DATA_API_KEY: "dummy-key", FETCH_LOG: log, FAKE_NOW_MS: String(NOW), STUB_TREASURY_FILE: csvFile, ...env },
    });
    const calls = fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n") : [];
    const d = JSON.parse(fs.readFileSync(path.join(t.dataDir, "intraday.json"), "utf8"));
    return { r, calls, d };
  } finally { t.cleanup(); }
};
const us2yErrors = (d) => (d.errors || []).filter((e) => e.startsWith("US2Y"));

test("Yahoo 2YY=F が取れず、財務省が取れるとき: US2Y は財務省の最新2行で埋まる。FRED は呼ばない。US2Y の errors は出ない", () => {
  const { r, calls, d } = runIntraday({ STUB_YAHOO_2Y: "fail", STUB_TREASURY: "ok" });
  assert.deepEqual(d.sentiment.US2Y, { label: "米2年債利回り", value: 4.72, prev: 4.65, change: 0.07, changePct: 1.51, source: "treasury:2Yr(前営業日値)" }, r.stdout + r.stderr);
  assert.deepEqual(us2yErrors(d), []);
  assert.ok(calls.every((u) => !/stlouisfed|fredgraph/i.test(u)), calls.join("\n"));
  assert.equal(calls.filter((u) => /home\.treasury\.gov/.test(u)).length, 1);
  assert.ok(calls.some((u) => /2YY%3DF/.test(u)));
  assert.match(r.stdout + r.stderr, /Yahoo 2YY=F を使えません（財務省へ）/); // 落ちた理由がログに残る
});

test("Yahoo 2YY=F が取れるときは Yahoo の値を使い、財務省は呼ばない（従来どおり）", () => {
  const { calls, d } = runIntraday({ STUB_YAHOO_2Y: "ok", STUB_TREASURY: "ok" });
  assert.equal(d.sentiment.US2Y.source, "yahoo:2YY=F");
  assert.equal(d.sentiment.US2Y.value, 4.6);
  assert.deepEqual(us2yErrors(d), []);
  assert.deepEqual(calls.filter((u) => /treasury|stlouisfed/.test(u)), []);
});

test("Yahoo も財務省もタイムアウトのとき: US2Y は null、errors は『US2Y: 財務省: …timeout』の1件（ダッシュボードの赤いバナーの形）。FRED は呼ばない", () => {
  const { calls, d } = runIntraday({ STUB_YAHOO_2Y: "fail", STUB_TREASURY: "timeout" });
  assert.equal(d.sentiment.US2Y, null);
  assert.deepEqual(us2yErrors(d), ["US2Y: 財務省: The operation was aborted due to timeout"]);
  assert.ok(calls.every((u) => !/stlouisfed/i.test(u)));
});

test("財務省が404のとき（米東部の10月）: 前の年では埋めず、『US2Y: 財務省: HTTP 404』で失敗する", () => {
  const { d } = runIntraday({ STUB_YAHOO_2Y: "fail", STUB_TREASURY: "404" });
  assert.equal(d.sentiment.US2Y, null);
  assert.match(us2yErrors(d)[0], /^US2Y: 財務省: HTTP 404/);
});
