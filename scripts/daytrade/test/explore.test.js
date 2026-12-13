"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const H = require("../h1history");
const E = require("../explore");
const R = require("../explore-report");
const B = require("../backtest");
const { createHistory, REGIME } = require("../histctx");
const { globalMtfStatus, symbolDirection } = require("../direction");
const { dailyLevelList } = require("../levels");
const { pairOf, PAIRS } = require("../pairs");
const { expiresAtMs } = require("../windows");
const csvio = require("../csvio");
const store = require("../../../mtf/lib/store");
const { main: btMain } = require("../../daytrade-backtest");
const { allSynth } = require("./bt-data");
const { tmpDir, rm, toH1Json } = require("./helpers");
const J = require("../jst");

const NOW = J.parseIso("2026-10-08T12:00:00+09:00");
const D = "2026-10-07";
const SPLIT = E.makeSplit(B.planDates(NOW, 10));
const approx = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, `${a} ≠ ${b}`);
const halfPipCeil = (v, pip) => Math.ceil(v / (pip / 2) - 1e-9) * (pip / 2);
const halfPipFloor = (v, pip) => Math.floor(v / (pip / 2) + 1e-9) * (pip / 2);

// ---- 小さな部品 ----
test("makeSplit: 計画日を二等分する（奇数なら前半が1日多い）。境界の日は後半。空・1日でも壊れない", () => {
  const dates = B.planDates(J.parseIso("2026-10-09T00:30:00+09:00"), 365);
  const s = E.makeSplit(dates);
  assert.equal(dates.length, 261);
  assert.deepEqual([s.first.days, s.second.days], [131, 130]);
  assert.equal(s.first.from, dates[0]);
  assert.equal(s.second.to, dates[dates.length - 1]);
  assert.equal(s.boundary, s.second.from);
  assert.equal(s.halfOf(dates[130]), E.FIRST_HALF);
  assert.equal(s.halfOf(dates[131]), E.SECOND_HALF);
  assert.equal(s.halfOf("2025-01-01"), E.FIRST_HALF);
  const even = E.makeSplit(["2026-01-05", "2026-01-06", "2026-01-07", "2026-01-08"]);
  assert.deepEqual([even.first.days, even.second.days, even.boundary], [2, 2, "2026-01-07"]);
  const one = E.makeSplit(["2026-01-05"]);
  assert.deepEqual([one.first.days, one.second.days], [1, 0]);
  assert.equal(one.halfOf("2026-01-05"), E.FIRST_HALF);
  const none = E.makeSplit([]);
  assert.deepEqual([none.first.days, none.second.days], [0, 0]);
});

test("windowOfHour: 8〜11・12〜15・16〜19・20〜23時、それ以外（0〜7時）は『その他』", () => {
  assert.deepEqual([7, 8, 11, 12, 15, 16, 19, 20, 23, 0].map(E.windowOfHour), ["0〜7時", "8〜11時", "8〜11時", "12〜15時", "12〜15時", "16〜19時", "16〜19時", "20〜23時", "20〜23時", "0〜7時"]);
});

test("nearestDaily: 最も近い日次レベルの種類と距離。売りなら上が『背』・下が『前』、買いは逆。同値は『同値』", () => {
  const eu = pairOf("EURUSD");
  const daily = { pivot: 1.1000, r1: 1.1050, r2: 1.1100, s1: 1.0950, s2: 1.0900, prev_high: 1.1060, prev_low: 1.0940 };
  let n = E.nearestDaily(daily, 1.1004, "sell", eu);
  assert.equal(n.label, "Pivot");
  approx(n.pips, 4);
  assert.equal(n.pos, "前"); // Pivot は価格の下 ＝ 売りの進行方向側
  n = E.nearestDaily(daily, 1.0996, "sell", eu);
  assert.equal(n.pos, "背");
  n = E.nearestDaily(daily, 1.0996, "buy", eu);
  assert.equal(n.pos, "前");
  n = E.nearestDaily(daily, 1.1000, "buy", eu);
  assert.deepEqual([n.label, n.pips, n.pos], ["Pivot", 0, "同値"]);
  // 同じ距離なら先に並べたレベル（Pivot → R1 → R2 → S1 → S2 → 前日高値 → 前日安値）
  n = E.nearestDaily({ ...daily, r1: 1.1010, prev_high: 1.1010 }, 1.1005, "sell", eu);
  assert.equal(n.label, "Pivot");
  assert.equal(E.nearestDaily(null, 1.1, "sell", eu), null);
  assert.equal(E.nearestDaily(daily, NaN, "sell", eu), null);
});

test("excursionOf / insideCloses: 約定した足から決済した足まで（足全体）。売りは上が逆行・下が順行", () => {
  const bars = [
    { t: 0, o: 1.1000, h: 1.1005, l: 1.0990, c: 1.0995 },
    { t: 1, o: 1.0995, h: 1.1012, l: 1.0980, c: 1.1008 },
    { t: 2, o: 1.1008, h: 1.1030, l: 1.0950, c: 1.0960 },
  ];
  let x = E.excursionOf(bars, 0, 1, "sell", 1.1000, 0.0001);
  approx(x.mae_pips, 12);
  approx(x.mfe_pips, 20);
  x = E.excursionOf(bars, 0, 1, "buy", 1.1000, 0.0001);
  approx(x.mae_pips, 20);
  approx(x.mfe_pips, 12);
  x = E.excursionOf(bars, 0, 99, "sell", 1.1000, 0.0001); // 範囲外は足の終わりまで
  approx(x.mfe_pips, 50);
  // 足がすべて有利な側なら逆行は 0
  x = E.excursionOf([{ t: 0, o: 1.1, h: 1.1, l: 1.0990, c: 1.0990 }], 0, 0, "sell", 1.1000, 0.0001);
  assert.deepEqual([x.mae_pips, x.mfe_pips > 0], [0, true]);
  // 『内側へ戻った終値』の数: 売りは終値がレンジ安値以上、買いは終値がレンジ高値以下（境界も内側）
  const tokyo = { high: 1.1010, low: 1.0990 };
  assert.equal(E.insideCloses(bars, 0, 2, "sell", tokyo), 2); // 1.0995・1.1008 が安値以上、1.0960 は外
  assert.equal(E.insideCloses(bars, 0, 2, "buy", tokyo), 3); // 買いは終値がレンジ高値以下なら内側（1.0960 も高値以下）
  assert.equal(E.insideCloses([{ t: 0, o: 1, h: 1, l: 1, c: 1.0990 }], 0, 0, "sell", tokyo), 1); // 境界ちょうど = 内側
  assert.equal(E.insideCloses(bars, 2, 2, "sell", tokyo), 0);
});

test("fakeoutCloses: SL・利確の案は決済した足の終値を数えない（決済の後に確定するため）。SL が約定した足で当たれば0本。時間切れは最終足まで", () => {
  const tokyo = { high: 1.1010, low: 1.0990 };
  const mk = (closes) => closes.map((c, i) => ({ t: i * J.HR, o: 1.1, h: 1.1, l: 1.1, c }));
  const IN = 1.0995, OUT = 1.0980; // 売りで、IN はレンジの内側（安値以上）、OUT は外側
  const bars = mk([OUT, IN, OUT, IN]);
  // 約定した足 0、SL の足 3（終値 IN）。間の足は 0〜2 の終値だけ → IN は足1の1本
  assert.equal(E.fakeoutCloses(bars, 0, 3, "SL", "sell", tokyo), 1);
  // 決済の足の終値（足3＝IN）を数えていたら 2 になる
  assert.equal(E.fakeoutCloses(bars, 0, 3, "TP1", "sell", tokyo), 1);
  assert.equal(E.fakeoutCloses(bars, 0, 3, "未決", "sell", tokyo), 2);
  // SL が約定した足（i0 == i1）で当たれば、約定から SL までに確定した終値は無い
  assert.equal(E.fakeoutCloses(mk([IN]), 0, 0, "SL", "sell", tokyo), 0);
  assert.equal(E.fakeoutCloses(mk([IN]), 0, 0, "未決", "sell", tokyo), 1);
});

test("tp1TicksOf: TP1 は障害の手前（evaluate と同じ置き方）。利益幅が丸めでちょうど0になる考えは置かない（浮動小数点の誤差で通さない）", () => {
  const usdchf = pairOf("USDCHF");
  const daily = (over = {}) => ({ pivot: 0.8200, r1: 0.8300, r2: 0.8400, s1: 0.7500, s2: 0.7400, prev_high: 0.8300, prev_low: 0.7500, ...over });
  const NO = { highs: [], lows: [], window: 24 };
  // 売り。S1 が価格の 3pips 下: TP1＝S1＋0.5pip（手前）→ 利益幅 2.5pips
  const t1 = E.tp1TicksOf({ side: "sell", price: 0.7942, daily: daily({ s1: 0.7939, prev_low: 0.7939 }), groups: NO, pair: usdchf });
  approx(t1, 79395, 1e-6);
  // 売り。障害が 0.5pip 下 → TP1＝価格そのもの（利益幅0）→ 置けない。USDCHF 0.7942 のティック換算は 79420.00000000001 になり、素の比較だと 0 より大きくなる
  assert.ok(require("../num").toTicks(0.7942, usdchf) !== 79420);
  assert.equal(E.tp1TicksOf({ side: "sell", price: 0.7942, daily: daily({ s1: 0.79415, prev_low: 0.79415 }), groups: NO, pair: usdchf }), null);
  // 障害が 0.2pip 下 → TP1 は価格より上（利益幅が負）→ 置けない
  assert.equal(E.tp1TicksOf({ side: "sell", price: 0.7942, daily: daily({ s1: 0.79418, prev_low: 0.79418 }), groups: NO, pair: usdchf }), null);
  // 買い（鏡）。R1 が 3pips 上: TP1＝R1−0.5pip
  const b1 = E.tp1TicksOf({ side: "buy", price: 0.7942, daily: daily({ r1: 0.7945, prev_high: 0.7945 }), groups: NO, pair: usdchf });
  approx(b1, 79445, 1e-6);
  assert.equal(E.tp1TicksOf({ side: "buy", price: 0.7942, daily: daily({ r1: 0.79425, prev_high: 0.79425 }), groups: NO, pair: usdchf }), null);
  // 進行方向（売りは下）に障害が1つも無ければ null（レベルがすべて価格より上）
  assert.equal(E.tp1TicksOf({ side: "sell", price: 0.7942, daily: daily({ s1: 0.9, s2: 0.9, prev_low: 0.9, pivot: 0.9, r1: 0.9, r2: 0.9, prev_high: 0.9 }), groups: NO, pair: usdchf }), null);
});

// ---- 型Bの試算の条件 ----
test("closedOutsideTwice: ブレイク側の終値が『連続した2本』確定している（15:00開始の足から数える。設計の時刻までに確定した足だけ）", () => {
  const eu = pairOf("EURUSD");
  const tokyo = { high: 1.1010, low: 1.0990, complete: true };
  const mk = (hours, closes) => hours.map((h, i) => ({ t: J.jstAt(D, `${String(h).padStart(2, "0")}:00`), o: 1.1, h: 1.1, l: 1.1, c: closes[i] }));
  const t19 = J.jstAt(D, "19:00");
  const OUT = 1.0985, IN = 1.0995;
  // 15・16時が外 → 16時の足が17:00に確定 → 19:00 の時点で成立（売り）
  assert.equal(E.closedOutsideTwice(mk([15, 16, 17], [OUT, OUT, IN]), "sell", D, t19, tokyo), true);
  // 外・内・外 は成立しない
  assert.equal(E.closedOutsideTwice(mk([15, 16, 17], [OUT, IN, OUT]), "sell", D, t19, tokyo), false);
  // 外が連続していても、間の足が欠けていれば（時刻が連続でなければ）成立しない
  assert.equal(E.closedOutsideTwice(mk([15, 17], [OUT, OUT]), "sell", D, t19, tokyo), false);
  // 2本目が設計の時刻より後に確定する足は数えない（18時開始の足は19:00に確定。t=19:00 ちょうどなら数える／18:30 なら数えない）
  const late = mk([17, 18], [OUT, OUT]);
  assert.equal(E.closedOutsideTwice(late, "sell", D, J.jstAt(D, "19:00"), tokyo), true);
  assert.equal(E.closedOutsideTwice(late, "sell", D, J.jstAt(D, "18:30"), tokyo), false);
  // 15:00 より前（東京レンジの中）の足は数えない
  assert.equal(E.closedOutsideTwice(mk([13, 14], [OUT, OUT]), "sell", D, t19, tokyo), false);
  // 買いは高値の外
  assert.equal(E.closedOutsideTwice(mk([15, 16], [1.1015, 1.1020]), "buy", D, t19, tokyo), true);
  assert.equal(E.closedOutsideTwice(mk([15, 16], [1.1015, 1.1020]), "sell", D, t19, tokyo), false);
  assert.ok(eu);
});

test("filterOf (ii): 東京レンジの幅 ≤ ADR20 × 割合（境界は含む）。レンジ未確定・ADRなしは通さない", () => {
  const f = (pct, ctx, meta) => E.filterOf(E.B_VARIANTS.find((v) => v.pct === pct), {})({ ctx, meta });
  const ctx = { tokyo: { high: 1.1030, low: 1.1000, complete: true } }; // 幅30pips
  assert.deepEqual([30, 40, 50].map((p) => f(p, ctx, { adr20: 0.0100 })), [true, true, true]); // 30%ちょうどは通る
  assert.deepEqual([30, 40, 50].map((p) => f(p, ctx, { adr20: 0.0090 })), [false, true, true]);
  assert.deepEqual([30, 40, 50].map((p) => f(p, ctx, { adr20: 0.0070 })), [false, false, true]);
  assert.equal(f(50, { tokyo: { ...ctx.tokyo, complete: false } }, { adr20: 0.0100 }), false);
  assert.equal(f(50, { tokyo: null }, { adr20: 0.0100 }), false);
  assert.equal(f(50, ctx, { adr20: 0 }), false);
  assert.equal(f(50, ctx, {}), false);
  assert.deepEqual(E.B_ADR_PCTS, [30, 40, 50]);
  assert.deepEqual(E.B_VARIANTS.map((v) => v.id), ["b_close2", "b_adr30", "b_adr40", "b_adr50"]);
});

// ---- 型C: 成行の判定 ----
test("walkMarket: SL・利確・同一足（SL先）・SLのギャップ・時間切れ（有効期限の前の最終足の終値）", () => {
  const bar = (i, o, h, l, c) => ({ t: i * J.HR, o, h, l, c });
  const flat = (i) => bar(i, 100, 100.5, 99.5, 100);
  const expires = 5 * J.HR;
  // 売り: SL 102、利確 98
  const walk = (bars) => E.walkMarket({ side: "sell", sl: 102, tp: 98, bars, i0: 0, expires });
  let r = walk([flat(0), bar(1, 100, 100, 97.9, 98.5), flat(2)]);
  assert.deepEqual([r.first_hit, r.hit_at, r.exit_price, r.bars_held, r.same_bar, r.gap], ["TP1", 1 * J.HR, 98, 1, false, false]);
  r = walk([flat(0), bar(1, 100, 102.0, 99, 100), flat(2)]); // 高値がSLにちょうど届く
  assert.deepEqual([r.first_hit, r.exit_price, r.same_bar], ["SL", 102, false]);
  r = walk([bar(0, 100, 102.5, 97.5, 100)]); // 同じ足に SL と利確 → SL先
  assert.deepEqual([r.first_hit, r.exit_price, r.same_bar, r.bars_held], ["SL", 102, true, 0]);
  r = walk([flat(0), bar(1, 103, 103.4, 102.8, 103)]); // 始値がSLを超えて始まる → 始値で損切り
  assert.deepEqual([r.first_hit, r.exit_price, r.gap], ["SL", 103, true]);
  r = walk([flat(0), flat(1), flat(2), flat(3), flat(4), bar(5, 100, 105, 90, 100)]); // 有効期限（5時間後）以降の足は見ない
  assert.deepEqual([r.first_hit, r.exit_price, r.bars_held, r.hit_at], ["未決", 100, 4, null]);
  // 買いは鏡
  r = E.walkMarket({ side: "buy", sl: 98, tp: 102, bars: [flat(0), bar(1, 100, 102.1, 99.9, 101)], i0: 0, expires });
  assert.deepEqual([r.first_hit, r.exit_price], ["TP1", 102]);
  r = E.walkMarket({ side: "buy", sl: 98, tp: 102, bars: [bar(0, 97, 97.5, 96.5, 97)], i0: 0, expires });
  assert.deepEqual([r.first_hit, r.exit_price, r.gap], ["SL", 97, true]);
  assert.equal(E.walkMarket({ side: "sell", sl: 102, tp: 98, bars: [flat(0)], i0: 1, expires }), null);
  assert.equal(E.walkMarket({ side: "sell", sl: 102, tp: 98, bars: [flat(9)], i0: 0, expires }), null);
  // at: その時刻に始まる足が欠けていれば（次の足から判定せず）判定しない
  assert.ok(E.walkMarket({ side: "sell", sl: 102, tp: 98, bars: [flat(0), flat(1)], i0: 1, expires, at: 1 * J.HR }));
  assert.equal(E.walkMarket({ side: "sell", sl: 102, tp: 98, bars: [flat(0), flat(2)], i0: 1, expires, at: 1 * J.HR }), null);
});

// ---- 型C: 場面を手で作る ----
// 模擬データの EURUSD（売り）／AUDUSD（買い）で、計画日 D の hour 時に、価格（直前の足の終値）を日次レベルの offset pips『手前』に置く。
// 設計の時刻より後の足は価格のまわりの平らな足にして、first で最初の足だけ差し替える
function craft({ code, hour = 8, label = "Pivot", offsetPips = 4, wrongSide = false, first = null }) {
  const { barsByCode, rowsByCode } = allSynth();
  const pair = pairOf(code);
  const t = J.jstAt(D, `${String(hour).padStart(2, "0")}:00`);
  const hist0 = createHistory({ barsByCode, rowsByCode, thresholds: REGIME });
  const r0 = hist0.ctxAt(pair, t, "A");
  const dir = symbolDirection(r0.ctx.mtfJson, code, globalMtfStatus(r0.ctx.mtfJson, r0.meta.asOf));
  assert.ok(dir.ok, "模擬データは MTF がそろう");
  const level = dailyLevelList(r0.ctx.daily).find((l) => l.label === label);
  const sell = dir.side === "sell";
  const sgn = (sell ? -1 : 1) * (wrongSide ? -1 : 1); // 売りならレベルの下（レベルが上＝背）
  const P = Number((level.price + sgn * offsetPips * pair.pip).toFixed(pair.digits));
  const bars = barsByCode[code];
  const i0 = bars.findIndex((b) => b.t === t);
  assert.ok(i0 > 0);
  bars[i0 - 1] = { ...bars[i0 - 1], h: Math.max(bars[i0 - 1].h, P), l: Math.min(bars[i0 - 1].l, P), c: P };
  const expires = expiresAtMs(D);
  for (let j = i0; j < bars.length && bars[j].t < expires; j++) bars[j] = { t: bars[j].t, o: P, h: P + pair.pip, l: P - pair.pip, c: P };
  if (first) bars[i0] = { t, ...first({ P, pip: pair.pip, side: dir.side, level: level.price, atr: null }) };
  // 差し替えたあとの入力（ATR は直前の足の終値の差し替えで少し変わる）
  const r1 = createHistory({ barsByCode, rowsByCode, thresholds: REGIME }).ctxAt(pair, t, "A");
  const run = E.runTypeC({ barsByCode, rowsByCode, nowMs: NOW, windowDays: 10, thresholds: REGIME, runDate: "2026-10-08", split: SPLIT });
  const rows = run.rows.filter((x) => x.symbol === code && x.gen_ms === t);
  return { rows, run, pair, side: dir.side, level, P, atr: r1.ctx.atr, t, barsByCode, i0 };
}
const pick = (rows, scheme, rule) => rows.find((r) => r.scheme === scheme && r.tp_rule === rule);

for (const code of ["EURUSD", "AUDUSD"]) {
  test(`型C ${code}: レベルの手前 4pips で背にする向きに入る。SL＝レベルの外側＋係数×ATR（0.5pip単位に丸め）、利確は固定10／15／20pips。平らな足なら時間切れで 0pips`, () => {
    const c = craft({ code });
    const sell = c.side === "sell", sgn = sell ? 1 : -1;
    const A = pick(c.rows, "A", "fix10"), Bs = pick(c.rows, "B", "fix10");
    assert.ok(A && Bs, "A案・B案とも出る");
    assert.equal(c.rows.filter((r) => r.tp_rule !== "tp1").length, 6, "固定3通り × A案・B案"); // tp1 は障害の有無で出ないことがある
    for (const r of c.rows) {
      assert.deepEqual([r.setup, r.variant, r.side, r.reached, r.nearest_level, r.level_pos, r.slot, r.fill_hour, r.window], ["C", "c", c.side, "到達", "Pivot", "背", "型C（毎時）", 8, "8〜11時"]);
      approx(r.worst_entry, c.P, 1e-9);
      approx(r.nearest_level_pips, 4, 1e-6);
      assert.equal(r.entry_low, r.entry_high);
      assert.equal(r.half, SPLIT.halfOf(D));
    }
    const slOf = (k) => (sell ? halfPipCeil(c.level.price + k * c.atr, c.pair.pip) : halfPipFloor(c.level.price - k * c.atr, c.pair.pip));
    approx(A.sl, slOf(0.5), 1e-9);
    approx(Bs.sl, slOf(1.0), 1e-9);
    approx(A.sl_pips, (sgn * (A.sl - c.P)) / c.pair.pip, 1e-6);
    assert.ok(A.sl_pips > 4, "SL はレベルの外側（価格よりレベルの分だけ遠い）");
    for (const [rule, pips] of [["fix10", 10], ["fix15", 15], ["fix20", 20]]) {
      const r = pick(c.rows, "A", rule);
      approx(r.profit_pips, pips, 1e-6);
      approx(r.tp, c.P - sgn * pips * c.pair.pip, 1e-9);
      approx(r.plan_rr, pips / r.sl_pips, 1e-6);
      // 平らな足（±1pip）は SL にも利確にも届かず、有効期限の前の最終足の終値（＝P）で時間切れ
      assert.deepEqual([r.first_hit, r.result], ["未決", "時間切れ"]);
      approx(r.pips_gross, 0, 1e-6);
      approx(r.pips_net, c.pair.quote === "USD" ? -1.2 : -1.6, 1e-6);
    }
    const tp1 = pick(c.rows, "A", "tp1");
    if (tp1) { // 障害が見つかるときだけ。TP1 は進行方向側で、利益幅は正
      assert.ok(sgn * (c.P - tp1.tp) > 0 && tp1.profit_pips > 0);
      assert.equal(tp1.result === "TP1" || tp1.result === "SL" || tp1.result === "時間切れ", true);
    }
    // 同じ考え（日・銘柄・向き・水準）は1回だけ。9時以外の毎時（価格はずっと同じ）で重ねて数えない
    assert.ok(c.run.stats.duplicates >= 1);
    assert.equal(c.run.rows.filter((r) => r.symbol === code && r.plan_date === D && r.nearest_level === "Pivot" && r.scheme === "A" && r.tp_rule === "fix10").length, 1);
  });
}

test("型C: 最初の足で SL に届けば SL（A案だけ届く高値ならA案だけ SL）。利確に届けば固定幅ちょうどの利益。同じ足に両方なら SL先", () => {
  // A案のSL（レベル＋0.5×ATR）ちょうどまで高値が届く足（売り）。B案のSLには届かない
  const c0 = craft({ code: "EURUSD" });
  const slA = pick(c0.rows, "A", "fix10").sl;
  const sell = c0.side === "sell";
  assert.ok(sell);
  const cSl = craft({ code: "EURUSD", first: ({ P, pip }) => ({ o: P, h: slA, l: P - 2 * pip, c: P }) });
  let a = pick(cSl.rows, "A", "fix10"), b = pick(cSl.rows, "B", "fix10");
  assert.deepEqual([a.first_hit, a.result, a.same_bar, a.gap], ["SL", "SL", false, false]);
  approx(a.pips_gross, -a.sl_pips, 1e-6);
  approx(a.r_gross, -1, 1e-9);
  approx(a.r_net, -1 - 1.2 / a.sl_pips, 1e-9);
  assert.equal(b.result, "時間切れ"); // B案のSLは遠い
  // 利確（10pips）に届き、SL には届かない
  const cTp = craft({ code: "EURUSD", first: ({ P, pip }) => ({ o: P, h: P + pip, l: P - 11 * pip, c: P - 5 * pip }) });
  a = pick(cTp.rows, "A", "fix10");
  const a15 = pick(cTp.rows, "A", "fix15");
  assert.deepEqual([a.first_hit, a.result, a.exit_ms, a.bars_held], ["TP1", "TP", cTp.t, 0]);
  approx(a.pips_gross, 10, 1e-6);
  approx(a.r_gross, 10 / a.sl_pips, 1e-9);
  assert.equal(a15.result, "時間切れ"); // 同じ値動きでも 15pips には届かない
  // 同じ足に SL と利確の両方 → SL先（same_bar）
  const cBoth = craft({ code: "EURUSD", first: ({ P, pip }) => ({ o: P, h: slA, l: P - 11 * pip, c: P }) });
  a = pick(cBoth.rows, "A", "fix10"); b = pick(cBoth.rows, "B", "fix10");
  assert.deepEqual([a.result, a.same_bar, b.result, b.same_bar], ["SL", true, "TP", false]); // B案はSLに届かない → 利確
  // 約定した足から決済した足までの最大逆行・順行（足全体の近似）
  approx(cBoth.rows.find((r) => r.scheme === "A" && r.tp_rule === "fix10").mae_pips, (slA - cBoth.P) / pairOf("EURUSD").pip, 1e-6);
  approx(cBoth.rows.find((r) => r.scheme === "A" && r.tp_rule === "fix10").mfe_pips, 11, 1e-6);
});

test("型C: 5pips を超えて離れていれば入らない（5.0pipsちょうどは入る）。向きの反対側（背にならないレベル）では入らない", () => {
  assert.equal(craft({ code: "EURUSD", offsetPips: 6 }).rows.length, 0);
  assert.ok(craft({ code: "EURUSD", offsetPips: 5 }).rows.length > 0);
  assert.equal(craft({ code: "EURUSD", offsetPips: 3, wrongSide: true }).rows.filter((r) => r.nearest_level === "Pivot").length, 0); // 売りの向きなのにレベルの『上に出た』価格
});

test("型C: 9時台は新規を出さない。毎時の判定は 8〜23時（9時を除く）で、計画日×銘柄あたり最大15回", () => {
  const c = craft({ code: "EURUSD", hour: 9 });
  assert.equal(c.rows.length, 0);
  const hours = new Set(c.run.rows.map((r) => r.fill_hour));
  assert.ok(!hours.has(9));
  assert.ok([...hours].every((h) => h >= 8 && h <= 23));
  assert.equal(c.run.stats.blockedHour, c.run.stats.days * PAIRS.length - c.run.stats.incomplete);
  assert.equal(c.run.rows.every((r) => r.reached === "到達" && r.cancelled_unreached === false), true);
});

test("型C: 件数の内訳（評価＝向きなし＋近くにレベルなし＋考え＋重複）。取引＝考え×A案・B案×利確（TP1 を置けない分を除く）", () => {
  const { run } = craft({ code: "EURUSD" });
  const s = run.stats;
  assert.equal(s.evaluations, s.noDirection + s.noNearLevel + s.events + s.duplicates);
  assert.equal(s.trades + s.tp1None + s.noBars, s.events * E.C_SCHEMES.length * E.C_TP_RULES.length);
  assert.equal(run.rows.length, s.trades);
  // どの取引も、SL幅・利益幅は正（TP1 は障害が手前すぎて利益幅が0以下になる考えを取引にしない）で、約定は必ず『到達』
  assert.ok(run.rows.every((r) => r.sl_pips > 0 && r.profit_pips > 0 && r.plan_rr > 0 && r.reached === "到達"));
});

// ---- 取引明細（既存の型A・型B）----
const synthRun = (extra = {}) => {
  const { barsByCode, rowsByCode } = allSynth();
  return B.runBacktestModes({ barsByCode, rowsByCode, nowMs: NOW, windowDays: 10, ...extra });
};

test("取引明細の集め役（onTrade）をつけても、既存の records・stats・集計は1つも変わらない", () => {
  const plain = synthRun();
  const col = E.createTradeCollector({ runDate: "2026-10-08", split: SPLIT });
  const withHook = synthRun({ onTrade: col.onTrade });
  assert.deepEqual(withHook.records, plain.records);
  assert.deepEqual(withHook.statsByMode, plain.statsByMode);
  assert.deepEqual(B.aggregate(withHook.records), B.aggregate(plain.records));
  assert.equal(col.rows.length, plain.records.length);
  assert.ok(plain.records.length > 10);
  // candFilter が無ければ（または全部通せば）同じ
  const all = synthRun({ candFilter: () => true });
  assert.deepEqual(all.records, plain.records);
  // 全部落とせば何も残らない（評価だけが数えられる）
  assert.equal(synthRun({ candFilter: () => false }).records.length, 0);
});

test("取引明細: 1案1行。記録と同じ順・同じ値。結果は TP1／SL／時間切れ／未到達。約定した案だけが決済・損益・MAE/MFE を持つ", () => {
  const col = E.createTradeCollector({ runDate: "2026-10-08", split: SPLIT });
  const { records } = synthRun({ onTrade: col.onTrade });
  assert.equal(col.rows.length, records.length);
  let filled = 0;
  col.rows.forEach((r, i) => {
    const rec = records[i];
    assert.deepEqual([r.plan_date, r.symbol, r.setup, r.scheme, r.side, r.sl_pips, r.profit_pips, r.plan_rr, r.reached], [rec.plan_date, rec.symbol, rec.setup, rec.scheme, rec.side, rec.sl_pips, rec.profit_pips, rec.plan_rr, rec.reached]);
    assert.equal(r.variant, "base");
    assert.equal(r.tp_rule, "tp1");
    assert.equal(r.half, SPLIT.halfOf(r.plan_date));
    assert.equal(r.sl_floor, B.SL_FLOOR_MODES.find((m) => m.id === rec.sl_floor).code);
    assert.equal(r.obstacle, B.OBSTACLE_DEFS.find((o) => o.id === rec.obstacle).code);
    assert.equal(r.slot, B.SLOT_LABEL[rec.slot]);
    assert.ok(r.nearest_level && r.level_pos);
    if (rec.reached !== "到達") {
      assert.equal(r.result, "未到達");
      assert.equal(r.exit_ms, null);
      assert.equal(r.pips_net, undefined);
      return;
    }
    filled++;
    assert.equal(r.result, rec.first_hit === "TP1" ? "TP1" : rec.first_hit === "SL" ? "SL" : "時間切れ");
    assert.deepEqual([r.pips_gross, r.pips_net, r.r_gross, r.r_net, r.exit_ms, r.fill_hour], [rec.pips_gross, rec.pips_net, rec.r_gross, rec.r_net, rec.exit_ms, rec.fill_hour]);
    assert.ok(r.exit_ms >= r.reached_ms);
    assert.ok(r.mae_pips >= 0 && r.mfe_pips >= 0);
    assert.equal(r.window, E.windowOfHour(r.fill_hour));
    if (r.result === "TP1") assert.ok(r.mfe_pips >= r.profit_pips - 1e-6, "利確までの順行は利益幅以上");
    if (r.result === "SL") assert.ok(r.mae_pips >= r.sl_pips - 1e-6 || r.gap, "損切りまでの逆行はSL幅以上");
  });
  assert.ok(filled > 0);
});

// ---- 出力 ----
test("tradesToCsv: 見出しは固定。1行目の列数と全行の列数が同じ。価格は銘柄の桁。口座・資金・ロットの列は無い", () => {
  const col = E.createTradeCollector({ runDate: "2026-10-08", split: SPLIT });
  synthRun({ onTrade: col.onTrade });
  const c = craft({ code: "EURUSD" });
  const rows = [...col.rows, ...c.rows];
  const text = R.tradesToCsv(rows);
  const parsed = csvio.parse(text);
  assert.deepEqual(parsed[0], R.TRADE_HEADER);
  assert.equal(parsed.length, rows.length + 1);
  assert.ok(parsed.every((p) => p.length === R.TRADE_HEADER.length));
  assert.equal(new Set(R.TRADE_HEADER).size, R.TRADE_HEADER.length);
  // 依頼の項目がそろっている
  for (const name of ["plan_date", "symbol", "setup", "scheme", "sl_floor", "obstacle", "side", "worst_entry", "sl_pips", "profit_pips", "plan_rr", "reached", "reached_time", "result", "exit_time", "pips_gross", "pips_net", "r_gross", "r_net", "mae_pips", "mfe_pips", "atr_pips", "vol", "nearest_level", "nearest_level_pips", "tokyo_high", "tokyo_low", "fakeout", "gen_time", "half"]) assert.ok(R.TRADE_HEADER.includes(name), name);
  assert.ok(!R.TRADE_HEADER.some((h) => /equity|(^|_)lots?($|_)|account|口座|資金/i.test(h)));
  const col2 = (name) => R.TRADE_HEADER.indexOf(name);
  for (const [i, r] of rows.entries()) {
    const digits = pairOf(r.symbol).digits;
    const p = parsed[i + 1];
    assert.equal(p[col2("worst_entry")].split(".")[1].length, digits);
    assert.match(p[col2("gen_time")], /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
    if (r.reached !== "到達") assert.deepEqual([p[col2("reached_time")], p[col2("exit_time")], p[col2("pips_net")], p[col2("mae_pips")]], ["", "", "", ""]);
    else assert.match(p[col2("exit_time")], /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
  }
  assert.ok(text.endsWith("\n") && !text.includes("\r"));
});

test("fx: 浮動小数点の誤差で -0.00 になる値は 0.00 と書く（負の値・空欄は今までどおり）", () => {
  assert.equal(R.fx(-5.7e-15, 2), "0.00");
  assert.equal(R.fx(-1e-12, 3), "0.000");
  assert.equal(R.fx(-0.004, 2), "0.00");
  assert.equal(R.fx(-0.006, 2), "-0.01");
  assert.equal(R.fx(-1.2, 1), "-1.2");
  assert.equal(R.fx(0, 2), "0.00");
  assert.equal(R.fx(null, 2), "");
  assert.equal(R.fx(NaN, 2), "");
});

// 到達 n 件の型Cの行（件数不足の境目の試験用）
function fakeC(n, { scheme = "A", rule = "fix10", symbol = "EURUSD", half = E.FIRST_HALF, win = 0 } = {}) {
  return Array.from({ length: n }, (_, i) => E.makeRow({
    run_date: "2026-10-08", plan_date: "2026-01-05", half, symbol, setup: "C", scheme, tp_rule: rule, variant: "c", atr_coef: 0.5, side: "sell",
    reached: "到達", first_hit: i % 3 === 0 ? "TP1" : i % 3 === 1 ? "SL" : "未決", plan_rr: 1, sl_pips: 8, profit_pips: 10, pips_gross: i % 3 === 0 ? 10 : -8, pips_net: i % 3 === 0 ? 8.8 : -9.2, r_gross: i % 3 === 0 ? 1.25 : -1, r_net: i % 3 === 0 ? 1.1 : -1.15,
    exit_ms: i * 1000, same_bar: false, gap: false, cancelled_unreached: false, window: E.TIME_WINDOWS[win].label, fill_hour: E.TIME_WINDOWS[win].from, yen_net_1lot: null,
  }));
}

test("summarize: 到達が 30 件未満（29）は件数不足、30 件は数字を出す。到達していない案は到達に数えない", () => {
  assert.equal(E.MIN_REACHED, 30);
  assert.equal(E.summarize(fakeC(29)).insufficient, true);
  assert.equal(E.summarize(fakeC(30)).insufficient, false);
  const unreached = E.makeRow({ symbol: "EURUSD", reached: "未到達", plan_rr: 1, sl_pips: 8, profit_pips: 10, cancelled_unreached: false });
  const s = E.summarize([...fakeC(29), unreached, unreached]);
  assert.deepEqual([s.n, s.reached, s.insufficient], [31, 29, true]); // 案が 31 件でも、到達は 29
});

function fakeExplore(cRows, bRows = []) {
  const stats = { days: 10, evaluations: 100, skipped: {}, incomplete: 0, blockedHour: 10, noDirection: 40, noNearLevel: 30, events: 20, duplicates: 10, noBars: 0, tp1None: 0, trades: cRows.length };
  return { typeC: { rows: cRows, stats }, typeB: E.B_VARIANTS.map((v) => ({ variant: v, rows: bRows.map((r) => ({ ...r, variant: v.id })), stats: {} })), rows: cRows };
}

test("exploreMarkdown: 件数不足の区分は件数だけで数字を出さない。30件の区分は数字。全期間・前半・後半と為替・XAUUSD を分け、コスト0とコスト込を並べる", () => {
  const rows = [...fakeC(29, { rule: "fix10" }), ...fakeC(30, { rule: "fix15" }), ...fakeC(40, { rule: "fix20", symbol: "XAUUSD", half: E.SECOND_HALF })];
  const md = R.exploreMarkdown({ runDate: "2026-10-08", split: SPLIT, baseRows: [], explore: fakeExplore(rows) });
  const lines = md.split("\n");
  const only = lines.indexOf("### 型C: 損切り係数 × 利確（為替（XAUUSD を除く））");
  assert.ok(only >= 0);
  const fx10 = lines.slice(only).find((l) => l.startsWith("| A案（係数0.5）× 固定10pips | 全期間"));
  const fx15 = lines.slice(only).find((l) => l.startsWith("| A案（係数0.5）× 固定15pips | 全期間"));
  assert.match(fx10, /\| 29 \| 29 \| 件数不足 \|/); // 件数は出す
  assert.ok(!/%/.test(fx10), "件数不足の区分に率は出さない");
  assert.match(fx15, /\| 30 \| 30 \| 33\.3% \|/);
  const fxTable = lines.slice(only, lines.indexOf("### 型C: 損切り係数 × 利確（XAUUSD）"));
  assert.ok(!fxTable.some((l) => l.includes("固定20pips") && /\| 40 \|/.test(l)), "XAUUSD の行は為替の表に混ざらない");
  const xau = lines.slice(lines.indexOf("### 型C: 損切り係数 × 利確（XAUUSD）")).find((l) => l.startsWith("| A案（係数0.5）× 固定20pips | 後半"));
  assert.match(xau, /\| 40 \| 40 \| 35\.0% \|/);
  const xauFirst = lines.slice(lines.indexOf("### 型C: 損切り係数 × 利確（XAUUSD）")).find((l) => l.startsWith("| A案（係数0.5）× 固定20pips | 前半"));
  assert.match(xauFirst, /\| 0 \| 0 \| 件数不足 \|/);
  // 見出し・期間・コスト
  for (const w of ["全期間", "前半", "後半", "実現R(グロス)", "実現R(コスト込)", "pips合計(グロス)", "pips合計(コスト込)", "件数不足", "時間帯別", "8〜11時", "20〜23時", "XAUUSD"]) assert.ok(md.includes(w), w);
  assert.ok(md.includes("1.2 pips") && md.includes("1.6 pips"));
  assert.ok(md.includes(`${SPLIT.first.from}〜${SPLIT.first.to}`) && md.includes(`${SPLIT.second.from}〜${SPLIT.second.to}`));
});

test("exploreMarkdown: 数字だけ。『良い』『採用すべき』などの判定の言葉を書かない", () => {
  const md = R.exploreMarkdown({ runDate: "2026-10-08", split: SPLIT, baseRows: [], explore: fakeExplore([...fakeC(50), ...fakeC(50, { scheme: "B" })]) });
  const text = md.replace(/有効期限/g, ""); // 『有効期限』は取引の期限の意味
  for (const w of ["良い", "良く", "悪い", "悪く", "採用", "有望", "有効", "優位", "推奨", "おすすめ", "勝てる", "儲か", "使える", "見込み", "期待できる", "改善", "優れ", "合格", "不合格", "失敗"]) assert.ok(!text.includes(w), `判定の言葉: ${w}`);
  assert.ok(md.includes("本番（ライブの候補・log.csv・shadow-log.csv・通知）には一切つながっていません"));
  // 口座・資金・ロットを書かない
  assert.ok(!/equity|資金|口座|ロット/i.test(md), "口座・資金・ロットの語は出さない");
});

// ---- 本番のルールを変えない ----
const SCRIPTS = path.join(__dirname, "..", "..");
const requiresOf = (file) => {
  const src = fs.readFileSync(file, "utf8");
  const out = [];
  for (const m of src.matchAll(/require\(\s*["'](\.[^"']*)["']\s*\)/g)) {
    let p = path.resolve(path.dirname(file), m[1]);
    if (fs.existsSync(p + ".js")) p += ".js"; else if (fs.existsSync(path.join(p, "index.js"))) p = path.join(p, "index.js");
    if (p.endsWith(".js") && fs.existsSync(p)) out.push(p);
  }
  return out;
};
const closure = (entry) => {
  const seen = new Set(), stack = [entry];
  while (stack.length) { const f = stack.pop(); if (seen.has(f)) continue; seen.add(f); stack.push(...requiresOf(f)); }
  return seen;
};

test("本番の入口（plan・notify・score）が読み込むファイルの中に、バックテスト・手法探索のコードは1つも無い", () => {
  const banned = ["explore.js", "explore-report.js", "backtest.js", "histctx.js", "report.js", "h1history.js"].map((n) => path.join(SCRIPTS, "daytrade", n));
  for (const entry of ["daytrade-plan.js", "daytrade-notify.js", "daytrade-score.js"]) {
    const files = closure(path.join(SCRIPTS, entry));
    assert.ok(files.size > 5, entry);
    for (const b of banned) assert.ok(!files.has(b), `${entry} が ${path.basename(b)} を読み込んでいます`);
  }
  // 手法探索は（バックテストの入口だけから）読み込まれる
  const bt = closure(path.join(SCRIPTS, "daytrade-backtest.js"));
  assert.ok(bt.has(path.join(SCRIPTS, "daytrade", "explore.js")) && bt.has(path.join(SCRIPTS, "daytrade", "explore-report.js")));
});

// ---- CLI ----
function writeHistory(dataDir) {
  const { barsByCode, rowsByCode } = allSynth();
  const entries = [];
  for (const pair of PAIRS) {
    entries.push({ file: path.join("history", `h1-${pair.code}.csv`), content: H.toCsv(barsByCode[pair.code], pair) });
    entries.push({ file: path.join("mtf", `ny-daily-${pair.code}.csv`), content: store.toCsv(rowsByCode[pair.code]) });
  }
  store.writeAll(dataDir, entries);
  const live = Object.fromEntries(PAIRS.map((p) => [p.code, barsByCode[p.code].slice(-500)]));
  fs.writeFileSync(path.join(dataDir, "h1-bars.json"), JSON.stringify({ as_of: "2026-10-08T05:00:00+09:00", pairs: toH1Json(live) }));
}
const quiet = () => { const out = []; return { out, io: { log: (m) => out.push(String(m)) } }; };
const ARGS = (dataDir) => [`--data-dir=${dataDir}`, "--no-risk-feed", "--now=2026-10-08T12:00:00+09:00", "--window-days=10"];

test("CLI: 既存の md・csv に加えて、取引明細 backtest-trades-<日付>.csv と backtest-explore-<日付>.md を書く。既存の md・csv の中身は探索の有無で変わらない", async () => {
  const dataDir = path.join(tmpDir(), "data");
  const dataDir2 = path.join(tmpDir(), "data");
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(dataDir2, { recursive: true });
    writeHistory(dataDir);
    writeHistory(dataDir2);
    const q = quiet();
    await btMain(ARGS(dataDir), {}, q.io);
    await btMain([...ARGS(dataDir2), "--no-explore"], {}, quiet().io);
    const f = (d, name) => path.join(d, "daytrade", name);
    assert.deepEqual(fs.readdirSync(path.join(dataDir, "daytrade")).sort(), ["backtest-2026-10-08.csv", "backtest-2026-10-08.md", "backtest-explore-2026-10-08.md", "backtest-trades-2026-10-08.csv"]);
    assert.deepEqual(fs.readdirSync(path.join(dataDir2, "daytrade")).sort(), ["backtest-2026-10-08.csv", "backtest-2026-10-08.md", "backtest-trades-2026-10-08.csv"]);
    for (const name of ["backtest-2026-10-08.csv", "backtest-2026-10-08.md"]) assert.equal(fs.readFileSync(f(dataDir, name), "utf8"), fs.readFileSync(f(dataDir2, name), "utf8"), `${name} は探索の有無で変わらない`);
    const withEx = csvio.parse(fs.readFileSync(f(dataDir, "backtest-trades-2026-10-08.csv"), "utf8"));
    const noEx = csvio.parse(fs.readFileSync(f(dataDir2, "backtest-trades-2026-10-08.csv"), "utf8"));
    const idx = withEx[0].indexOf("setup");
    assert.deepEqual(withEx[0], R.TRADE_HEADER);
    assert.ok(noEx.slice(1).every((r) => r[idx] === "A" || r[idx] === "B"), "--no-explore は既存の型A・型Bだけ");
    assert.ok(withEx.slice(1).some((r) => r[idx] === "C"));
    assert.equal(withEx.slice(1).filter((r) => r[idx] !== "C" && r[R.TRADE_HEADER.indexOf("variant")] === "base").length, noEx.length - 1);
    const md = fs.readFileSync(f(dataDir, "backtest-explore-2026-10-08.md"), "utf8");
    assert.match(md, /^# 手法探索（バックテスト専用）/);
    assert.ok(md.includes("## 型C『水準背負い』") && md.includes("## 型B『だまし』を除く試算") && md.includes("件数不足"));
    assert.match(q.out.join("\n"), /取引明細 \d+行/);
  } finally { rm(path.dirname(dataDir)); rm(path.dirname(dataDir2)); }
});

test("CLI: --dry-run は取引明細・探索の md も書かない", async () => {
  const dataDir = path.join(tmpDir(), "data");
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    writeHistory(dataDir);
    const list = () => fs.readdirSync(dataDir, { recursive: true }).sort().join("\n");
    const before = list();
    const q = quiet();
    await btMain([...ARGS(dataDir), "--dry-run"], {}, q.io);
    assert.equal(list(), before);
    assert.match(q.out.join("\n"), /取引明細 \d+行/);
  } finally { rm(path.dirname(dataDir)); }
});
