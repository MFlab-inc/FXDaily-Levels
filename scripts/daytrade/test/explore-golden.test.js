"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const H = require("../h1history");
const { aggregate } = require("../backtest");
const { toCsv } = require("../report");
const { runWithExplore } = require("../explore-report");
const { PAIRS } = require("../pairs");
const store = require("../../../mtf/lib/store");
const J = require("../jst");

/**
 * 結果の固定（ゴールデン）: 取引明細（backtest-trades-…csv）と手法探索の要約（backtest-explore-…md）を、
 * コミット済みの H1 履歴（data/history）と日足（data/mtf）から一字も違わず再現できること。あわせて、取引明細をつけても既存の集計（backtest-…csv）は変わらないこと。
 * 型C・型Bの試算・取引明細の計算を意図して変えたときは、次のコマンドで結果を作り直して、差分を確かめてからコミットする:
 *   node scripts/daytrade-backtest.js --no-fetch --now=2026-10-09T00:30:00+09:00
 * （ボラ状態の閾値は risk-feed を取りに行く。取れなければ同じ数値の既定値 50／80／95 になり、取引明細・探索の md は変わらない）
 */
const DATA = path.join(__dirname, "..", "..", "..", "data");
const TRADES = path.join(DATA, "daytrade", "backtest-trades-2026-10-09.csv");
const MD = path.join(DATA, "daytrade", "backtest-explore-2026-10-09.md");
const AGG = path.join(DATA, "daytrade", "backtest-2026-10-09.csv");
const LAST_DATE = "2026-10-07";

test("手法探索: コミット済みの履歴から、取引明細 CSV と探索の md を再現できる。既存の集計 CSV は取引明細をつけても変わらない", { skip: !(fs.existsSync(TRADES) && fs.existsSync(MD)) }, () => {
  const barsByCode = {}, rowsByCode = {};
  for (const p of PAIRS) {
    barsByCode[p.code] = H.readH1(DATA, p.code);
    // 日足（data/mtf）は毎日の更新で増えていく。結果の窓の最終日までに切って、あとから追記された行で結果が変わらないようにする
    const rows = (store.readRows(DATA, p.code) || []).filter((r) => r.date <= LAST_DATE);
    if (rows.length) rowsByCode[p.code] = rows;
  }
  const run = runWithExplore({ barsByCode, rowsByCode, nowMs: J.parseIso("2026-10-09T00:30:00+09:00"), windowDays: 365 });
  assert.equal(run.tradesCsv, fs.readFileSync(TRADES, "utf8"));
  assert.equal(run.md, fs.readFileSync(MD, "utf8"));
  assert.equal(toCsv(aggregate(run.records)), fs.readFileSync(AGG, "utf8"));
});
