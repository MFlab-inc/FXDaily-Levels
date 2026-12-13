"use strict";
const N = require("./num");
const { PAIRS, pairOf } = require("./pairs");
const { SCHEMES } = require("./evaluate");
const { dailyLevelList, firstObstacle } = require("./levels");
const { globalMtfStatus, symbolDirection } = require("./direction");
const { coversExpiry } = require("./fill");
const { costThresholdPips, tpMarginPips } = require("./sizing");
const { createHistory } = require("./histctx");
const { expiresAtMs, noNewEntryReason, planDateOf } = require("./windows");
const { HR, jstAt, jstDow } = require("./jst");
const B = require("./backtest");

/**
 * 手法探索の土台（バックテスト専用。ライブの生成器・並行記録・通知・log.csv には一切つながない）。
 * 依頼（2026-12-13 本人承認）: ①バックテストの取引明細（1案1行）②探索用の型（型C『水準背負い』・型Bの『だまし』を除く試算）③過学習を避ける出し方。
 * ここは計算だけ（出力の形は explore-report.js）。ライブの evaluate()・fill.js・levels.js・direction.js・sizing.js は読むだけで、変えない。
 * 迷った点は docs/daytrade-plan-impl-notes.md の Q99〜（仮の読みで進めている）。
 */

// ---- 設定（探索用の仮の値。Q99〜）----
const C_PROX_PIPS = 5; // 型C: 価格が日次レベルから 5pips 以内に『近づいた』とき（本人の裁量取引の分析と同じ値）
const C_FROM_HOUR = 8; // 型C: 毎時00分（JST 8〜23時）に判定する
const C_TO_HOUR = 24;
const C_SCHEMES = SCHEMES; // 損切り＝レベルの外側＋係数×ATR。係数は既存の A案 0.5・B案 1.0
const C_TP_RULES = [
  { id: "fix10", label: "固定10pips", pips: 10 },
  { id: "fix15", label: "固定15pips", pips: 15 },
  { id: "fix20", label: "固定20pips", pips: 20 },
  { id: "tp1", label: "TP1（最初の障害の手前）", pips: null },
];
// 時間帯（約定した足の開始時刻・JST）。8〜23時を4時間ずつ。0〜7時は『その他』（既存の型A・型Bの約定が入る）
const TIME_WINDOWS = [
  { id: "08-11", label: "8〜11時", from: 8, to: 12 },
  { id: "12-15", label: "12〜15時", from: 12, to: 16 },
  { id: "16-19", label: "16〜19時", from: 16, to: 20 },
  { id: "20-23", label: "20〜23時", from: 20, to: 24 },
];
const OTHER_WINDOW = "0〜7時";
const windowOfHour = (h) => (TIME_WINDOWS.find((w) => h >= w.from && h < w.to) || { label: OTHER_WINDOW }).label;
const MIN_REACHED = 30; // 到達がこれ未満の区分は『件数不足』
const B_ADR_PCTS = [30, 40, 50]; // 型Bの試算 (ii): 東京レンジの幅が ADR20 の何%以下の日だけにするか
const B_VARIANTS = [
  { id: "b_close2", label: "(i) ブレイク後に H1 終値がレンジの外で2本続けて確定してから、戻りを待つ" },
  ...B_ADR_PCTS.map((p) => ({ id: `b_adr${p}`, pct: p, label: `(ii) 東京レンジの幅が ADR20 の ${p}% 以下の日だけ` })),
];
const FIRST_HALF = "前半", SECOND_HALF = "後半";
const isFx = (symbol) => symbol !== "XAUUSD"; // 為替（XAUUSD を除く）。XAUUSD は pips の単位（1pip＝0.1ドル）も件数の偏りも別なので、分けて見る

// ---- 期間の分け方（前半・後半）----
// 計画日（平日）の数で二等分する。365日の窓ではおよそ6か月ずつ。前半が1日多いことがある（奇数のとき）
function makeSplit(dates) {
  const boundary = dates.length ? dates[Math.ceil(dates.length / 2)] ?? "9999-12-31" : "9999-12-31";
  const firstDays = dates.filter((d) => d < boundary), secondDays = dates.filter((d) => d >= boundary);
  return {
    boundary, halfOf: (planDate) => (planDate < boundary ? FIRST_HALF : SECOND_HALF),
    first: { from: firstDays[0] ?? null, to: firstDays[firstDays.length - 1] ?? null, days: firstDays.length },
    second: { from: secondDays[0] ?? null, to: secondDays[secondDays.length - 1] ?? null, days: secondDays.length },
    days: dates.length,
  };
}

function lowerBound(bars, t) {
  let lo = 0, hi = bars.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (bars[m].t < t) lo = m + 1; else hi = m; }
  return lo;
}

// ---- 取引明細の材料 ----
// 最も近い日次レベルの種類と距離。pos は Entry から見た位置: 『背』= 進行方向と反対側（売りなら上・買いなら下）、『前』= 進行方向側、『同値』= 価格が同じ
function nearestDaily(daily, price, side, pair) {
  if (!daily || !Number.isFinite(price)) return null;
  let best = null;
  for (const l of dailyLevelList(daily)) {
    const d = Math.abs(l.price - price);
    if (best === null || d < best.d - N.EPS) best = { ...l, d };
  }
  if (!best) return null;
  const diff = best.price - price;
  const behind = side === "sell" ? diff > N.EPS : diff < -N.EPS;
  const front = side === "sell" ? diff < -N.EPS : diff > N.EPS;
  return { label: best.label, pips: best.d / pair.pip, pos: behind ? "背" : front ? "前" : "同値" };
}

// 約定した足から決済した足まで（H1足の高安だけの近似。約定した足・決済した足は足全体を使う）の最大逆行・最大順行（pips）
function excursionOf(bars, i0, i1, side, entry, pip) {
  let mae = 0, mfe = 0;
  for (let i = i0; i <= i1 && i < bars.length; i++) {
    const b = bars[i];
    const adverse = side === "sell" ? b.h - entry : entry - b.l;
    const favorable = side === "sell" ? entry - b.l : b.h - entry;
    if (adverse > mae) mae = adverse;
    if (favorable > mfe) mfe = favorable;
  }
  return { mae_pips: mae / pip, mfe_pips: mfe / pip };
}

// 型B『だまし』: H1 終値が東京レンジの内側へ戻った足の数（i0〜i1 の足の終値を数える）。
// 『内側』= ブレイクした側のレンジ端を超えて戻した終値（売り＝終値がレンジ安値以上、買い＝終値がレンジ高値以下）
function insideCloses(bars, i0, i1, side, tokyo) {
  let n = 0;
  for (let i = i0; i <= i1 && i < bars.length; i++) {
    const c = bars[i].c;
    if (side === "sell" ? c - tokyo.low > -N.EPS : tokyo.high - c > -N.EPS) n++;
  }
  return n;
}

// 依頼は『到達してから SL までの間に H1 終値が内側へ戻ったか』。足の終値は足の終わりに確定するので、SL・利確で決済した足の終値は決済の後（『間』の外）。
// そのため SL・利確の案は、約定した足から決済の1つ手前の足まで（SL が約定した足で当たれば0本）。時間切れは最終足の終値で決済するので、最終足まで数える（Q113）
function fakeoutCloses(bars, i0, i1, firstHit, side, tokyo) {
  return insideCloses(bars, i0, firstHit === "未決" ? i1 : i1 - 1, side, tokyo);
}

const resultOf = (reached, firstHit, tpKind) => (reached !== "到達" ? "未到達" : firstHit === "TP1" ? tpKind : firstHit === "SL" ? "SL" : "時間切れ");

// 取引1件（1行）。metrics()（backtest.js）が読む項目（reached・first_hit・plan_rr・r_gross・r_net・pips_gross・pips_net・exit_ms・same_bar・gap・yen_net_1lot・cancelled_unreached）を
// そのまま持つので、既存の集計関数を使い回せる。CSV の列は explore-report.js の TRADE_COLUMNS
function makeRow(f) {
  return { variant: "", tp_rule: "tp1", sl_floor: "", obstacle: "", ...f };
}

// 既存のバックテストの1案（onTrade の材料）→ 取引1件。型A・型B（SL下限方式 × 障害の定義の4通り）と、型Bの試算（variant）
function rowFromBacktest(p, { runDate, split, variant = "base" }) {
  const { record, rec, res, pair, scheme: s, x, sim, D, bars } = p;
  const reachedBar = sim.reached === "到達";
  const sc = reachedBar ? sim.schemes[s.name] : null;
  const entry = res.worst_entry;
  const base = makeRow({
    run_date: runDate, plan_date: D, half: split.halfOf(D), weekday: B.WEEKDAY[record.weekday], slot: B.SLOT_LABEL[rec.slot], symbol: pair.code, setup: res.setup, scheme: s.name, atr_coef: s.k,
    variant, sl_floor: B.SL_FLOOR_MODES.find((m) => m.id === p.slFloor).code, obstacle: B.OBSTACLE_DEFS.find((o) => o.id === p.obstacle).code,
    side: res.side, gen_ms: rec.gen, entry_low: res.band.low, entry_high: res.band.high, worst_entry: entry, sl: x.sl, tp: x.tp, sl_pips: x.sl_pips, profit_pips: x.profit_pips, plan_rr: x.rr,
    reached: record.reached, reached_ms: record.reached_ms ?? null, cancelled_unreached: record.cancelled_unreached,
    atr_pips: res.atr_pips, vol: rec.meta.vol, yen_net_1lot: null,
    first_hit: undefined, exit_ms: null, same_bar: false, gap: false, fill_hour: null, window: "",
    result: resultOf(record.reached, record.first_hit, "TP1"),
  });
  const near = nearestDaily(rec.ctx.daily, entry, res.side, pair);
  if (near) Object.assign(base, { nearest_level: near.label, nearest_level_pips: near.pips, level_pos: near.pos });
  const tk = rec.ctx.tokyo;
  if (res.setup === "B" && tk && tk.complete) {
    Object.assign(base, { tokyo_high: tk.high, tokyo_low: tk.low, tokyo_range_pips: (tk.high - tk.low) / pair.pip, tokyo_range_adr_pct: rec.meta.adr20 > 0 ? ((tk.high - tk.low) / rec.meta.adr20) * 100 : null });
  }
  if (!reachedBar || !sc) return base;
  const i0 = lowerBound(bars, sim.reached_at), i1 = i0 + sc.bars_held;
  Object.assign(base, {
    first_hit: record.first_hit, exit_ms: record.exit_ms, bars_held: sc.bars_held, same_bar: record.same_bar, gap: record.gap, fill_hour: record.fill_hour, window: windowOfHour(record.fill_hour),
    pips_gross: record.pips_gross, pips_net: record.pips_net, r_gross: record.r_gross, r_net: record.r_net, cost_pips: record.cost_pips,
    ...excursionOf(bars, i0, i1, res.side, entry, pair.pip),
  });
  if (res.setup === "B" && base.tokyo_high !== undefined) {
    const n = fakeoutCloses(bars, i0, i1, record.first_hit, res.side, { high: base.tokyo_high, low: base.tokyo_low });
    Object.assign(base, { fakeout: n > 0 ? 1 : 0, fakeout_closes: n });
  }
  return base;
}

// 既存のバックテストの onTrade をそのまま使える集め役
function createTradeCollector({ runDate, split, variant = "base" }) {
  const rows = [];
  return { rows, onTrade: (p) => rows.push(rowFromBacktest(p, { runDate, split, variant })) };
}

// ---- 型B の試算 ----
// (i) ブレイク後に、H1 終値がレンジの外（ブレイクした側）で『2本続けて』確定している（連続した2つの時間。どちらも設計の時刻までに確定）。15:00 開始の足から数える
function closedOutsideTwice(bars, side, planDate, t, tokyo) {
  const from = jstAt(planDate, "09:00") + 6 * HR;
  let prev = null;
  for (let i = lowerBound(bars, from); i < bars.length && bars[i].t + HR <= t; i++) {
    const b = bars[i];
    const out = side === "sell" ? b.c < tokyo.low : b.c > tokyo.high;
    if (out && prev !== null && prev === b.t - HR) return true;
    prev = out ? b.t : null;
  }
  return false;
}
function filterOf(variant, barsByCode) {
  if (variant.id === "b_close2") {
    return ({ pair, res, ctx, t }) => Boolean(ctx.tokyo?.complete) && closedOutsideTwice(barsByCode[pair.code], res.side, planDateOf(t), t, ctx.tokyo);
  }
  return ({ ctx, meta }) => Boolean(ctx.tokyo?.complete) && meta.adr20 > 0 && (ctx.tokyo.high - ctx.tokyo.low) <= (variant.pct / 100) * meta.adr20 + N.EPS;
}

// 型B（SL下限方式 (a)・障害の定義 (a)＝ライブの規則）に条件を足した場合。型Aは評価しても数えない（型Bと独立）
function runTypeBVariants({ barsByCode, rowsByCode, nowMs, windowDays, thresholds, runDate, split, onProgress }) {
  const out = [];
  for (const v of B_VARIANTS) {
    const col = createTradeCollector({ runDate, split, variant: v.id });
    const filter = filterOf(v, barsByCode);
    const r = B.runBacktest({ barsByCode, rowsByCode, nowMs, windowDays, thresholds, slFloor: "reject", obstacle: "both", onTrade: col.onTrade, candFilter: (c) => c.setup === "B" && filter(c), onProgress: onProgress ? () => onProgress(v.id) : undefined });
    out.push({ variant: v, rows: col.rows, stats: r.stats });
  }
  return out;
}

// ---- 型C『水準背負い』----
// 約定は成行（設計の時刻の現在値＝直前に確定した H1 の終値 [Q27] で入ったとみなす）。次の足（設計の時刻に始まる足）から先を判定する。
// 判定の順序は fill.js の出口の規則と同じ（同一足に SL と利確が両方入れば SL 先。SL の始値ギャップは始値で損切り、利確は利確の価格）。有効期限（翌3:00）まで決着しなければ最終足の終値で決済した扱い（時間切れ）。
// at を渡すと、その時刻に始まる足があるときだけ判定する（足が欠けていれば null。欠けた足の次の足から判定しない）
function walkMarket({ side, sl, tp, bars, i0, expires, at }) {
  if (i0 >= bars.length || bars[i0].t >= expires) return null;
  if (at !== undefined && bars[i0].t !== at) return null;
  const sell = side === "sell";
  const res = { first_hit: "未決", hit_at: null, same_bar: false, gap: false, exit_price: null, bars_held: 0 };
  let last = i0;
  for (let j = i0; j < bars.length && bars[j].t < expires; j++) {
    const b = bars[j];
    last = j;
    const slHit = sell ? b.h - sl > -N.EPS : sl - b.l > -N.EPS;
    const tpHit = sell ? tp - b.l > -N.EPS : b.h - tp > -N.EPS;
    if (slHit) {
      const gapped = sell ? b.o - sl > -N.EPS : sl - b.o > -N.EPS;
      Object.assign(res, { first_hit: "SL", hit_at: b.t, same_bar: tpHit, gap: gapped && Math.abs(b.o - sl) > N.EPS, exit_price: gapped ? b.o : sl });
      break;
    }
    if (tpHit) { Object.assign(res, { first_hit: "TP1", hit_at: b.t, exit_price: tp }); break; }
  }
  if (res.first_hit === "未決") res.exit_price = bars[last].c;
  res.bars_held = last - i0;
  return res;
}

// TP1: 現在値から進行方向で最初の障害（日次レベル7本・H1の群の両方＝障害の定義 (a)）の手前。evaluate() と同じ置き方（手前の幅を空け、0.5pip 単位に Entry 側へ丸め）。
// ティックで EPS つきに比べる（価格のティック換算には浮動小数点の誤差が乗る）。障害が無い・利益幅が0以下なら null（Q102）
function tp1TicksOf({ side, price, daily, groups, pair }) {
  const ob = firstObstacle(side, price, daily, groups, "both");
  if (!ob) return null;
  const sell = side === "sell";
  const marginT = tpMarginPips(pair) * N.ticksPerPip(pair);
  const obT = N.toTicks(ob.price, pair);
  const tpT = sell ? N.ceilTo(obT + marginT) : N.floorTo(obT - marginT);
  const profitT = (sell ? 1 : -1) * (N.toTicks(price, pair) - tpT);
  return N.gt(profitT, 0) ? tpT : null;
}

function runTypeC({ barsByCode, rowsByCode, nowMs, windowDays = 365, thresholds, runDate, split, onProgress = () => {} }) {
  const hist = createHistory({ barsByCode, rowsByCode, thresholds });
  const rows = [];
  const stats = { days: 0, evaluations: 0, skipped: {}, incomplete: 0, blockedHour: 0, noDirection: 0, noNearLevel: 0, events: 0, duplicates: 0, noBars: 0, tp1None: 0, trades: 0 };
  const skip = (why) => { stats.skipped[why] = (stats.skipped[why] || 0) + 1; };
  for (const D of B.planDates(nowMs, windowDays)) {
    const expires = expiresAtMs(D);
    for (const pair of PAIRS) {
      const bars = barsByCode[pair.code];
      if (!bars || !coversExpiry(bars, D)) { stats.incomplete++; continue; }
      const seen = new Set(); // 同じ計画日・銘柄・向き・水準の考えは1回だけ建てる（既存の再設計と同じ考え。Q25）
      for (let h = C_FROM_HOUR; h < C_TO_HOUR; h++) {
        const t = jstAt(D, `${String(h).padStart(2, "0")}:00`);
        if (noNewEntryReason(t, D)) { stats.blockedHour++; continue; } // 9時台など、新規を出さない時間（仕様 2-3）
        const r = hist.ctxAt(pair, t, "A");
        if (r.skip || !r.ctx.daily || !r.ctx.adr) { skip(r.skip || "日次レベル／ADRなし"); continue; }
        stats.evaluations++;
        const mtfSt = globalMtfStatus(r.ctx.mtfJson, r.meta.asOf);
        const dir = symbolDirection(r.ctx.mtfJson, pair.code, mtfSt);
        if (!dir.ok) { stats.noDirection++; continue; }
        const ctx = r.ctx, side = dir.side, sell = side === "sell";
        // 進行方向と反対側（売りなら上・買いなら下）にある日次レベルのうち、価格から 5pips 以内で最も近いもの。『背にする』水準
        const tol = C_PROX_PIPS * pair.pip;
        let level = null;
        for (const l of dailyLevelList(ctx.daily)) {
          const d = sell ? l.price - ctx.price : ctx.price - l.price;
          if (d > N.EPS && d - tol < N.EPS && (level === null || d < level.d - N.EPS)) level = { ...l, d };
        }
        if (!level) { stats.noNearLevel++; continue; }
        const idea = `${side}|${level.label}`;
        if (seen.has(idea)) { stats.duplicates++; continue; }
        seen.add(idea);
        stats.events++;
        const i0 = lowerBound(bars, t);
        const tpPip = N.ticksPerPip(pair);
        const atrT = N.toTicks(ctx.atr, pair), LT = N.toTicks(level.price, pair), PT = N.toTicks(ctx.price, pair);
        const sgn = sell ? 1 : -1;
        const tp1T = tp1TicksOf({ side, price: ctx.price, daily: ctx.daily, groups: ctx.groups, pair });
        for (const s of C_SCHEMES) {
          const slT = sell ? N.ceilTo(LT + s.k * atrT) : N.floorTo(LT - s.k * atrT); // レベルの外側へ 0.5pip 単位に丸める
          const slPips = Math.abs(slT - PT) / tpPip;
          for (const rule of C_TP_RULES) {
            const tpT = rule.pips !== null ? PT - sgn * rule.pips * tpPip : tp1T;
            const profitPips = tpT === null ? null : (sgn * (PT - tpT)) / tpPip;
            if (tpT === null || !N.gt(profitPips, 0)) { stats.tp1None++; continue; }
            const sim = walkMarket({ side, sl: N.fromTicks(slT, pair), tp: N.fromTicks(tpT, pair), bars, i0, expires, at: t });
            if (!sim) { stats.noBars++; continue; }
            const entry = ctx.price, slP = N.fromTicks(slT, pair), tpP = N.fromTicks(tpT, pair);
            const gross = (sgn * (entry - sim.exit_price)) / pair.pip;
            const cost = costThresholdPips(pair);
            const exitMs = sim.hit_at ?? expires;
            rows.push(makeRow({
              run_date: runDate, plan_date: D, half: split.halfOf(D), weekday: B.WEEKDAY[jstDow(jstAt(D, "12:00"))], slot: "型C（毎時）", symbol: pair.code, setup: "C", scheme: s.name, atr_coef: s.k,
              variant: "c", tp_rule: rule.id, tp_kind: rule.id === "tp1" ? "TP1" : "TP", side, gen_ms: t, entry_low: entry, entry_high: entry, worst_entry: entry, sl: slP, tp: tpP, sl_pips: slPips, profit_pips: profitPips, plan_rr: profitPips / slPips,
              reached: "到達", reached_ms: t, cancelled_unreached: false, atr_pips: ctx.atr / pair.pip, vol: r.meta.vol, yen_net_1lot: null,
              first_hit: sim.first_hit, exit_ms: exitMs, bars_held: sim.bars_held, same_bar: sim.same_bar, gap: sim.gap, fill_hour: h, window: windowOfHour(h),
              pips_gross: gross, cost_pips: cost, pips_net: gross - cost, r_gross: gross / slPips, r_net: (gross - cost) / slPips,
              result: resultOf("到達", sim.first_hit, rule.id === "tp1" ? "TP1" : "TP"),
              nearest_level: level.label, nearest_level_pips: level.d / pair.pip, level_pos: "背",
              ...excursionOf(bars, i0, i0 + sim.bars_held, side, entry, pair.pip),
            }));
            stats.trades++;
          }
        }
      }
    }
    stats.days++;
    onProgress(D);
  }
  return { rows, stats };
}

// ---- 集計（既存の metrics() を使い回す。件数不足の印・期間・スコープ）----
function summarize(rows) {
  const m = B.metrics(rows);
  const filled = rows.filter((r) => r.reached === "到達");
  const mean = (a) => (a.length ? a.reduce((s, v) => s + v, 0) / a.length : null);
  return { ...m, sl_pips_avg: mean(rows.map((r) => r.sl_pips)), profit_pips_avg: mean(rows.map((r) => r.profit_pips)), r_gross_sum: filled.reduce((s, r) => s + r.r_gross, 0), r_net_sum: filled.reduce((s, r) => s + r.r_net, 0), insufficient: m.reached < MIN_REACHED };
}
const PERIODS = [["全期間", () => true], [FIRST_HALF, (r) => r.half === FIRST_HALF], [SECOND_HALF, (r) => r.half === SECOND_HALF]];
const SCOPES = [["為替（XAUUSD を除く）", (r) => isFx(r.symbol)], ["XAUUSD", (r) => !isFx(r.symbol)]];

// 条件（keyOf で決まる区分）× スコープ × 期間 の集計行。区分の並びは入力の出現順ではなく groups（呼び出し側が決めた並び）
function table(rows, groups) {
  const out = [];
  for (const g of groups) {
    const base = rows.filter(g.match);
    for (const [scope, inScope] of SCOPES) for (const [period, inPeriod] of PERIODS) {
      const sel = base.filter((r) => inScope(r) && inPeriod(r));
      out.push({ group: g, scope, period, ...summarize(sel) });
    }
  }
  return out;
}

// 探索の本体: 型C と 型Bの試算を走らせる（既存のバックテストの records は呼び出し側が別に持つ）
function runExplore({ barsByCode, rowsByCode, nowMs, windowDays = 365, thresholds, runDate, split, onProgress }) {
  const c = runTypeC({ barsByCode, rowsByCode, nowMs, windowDays, thresholds, runDate, split, onProgress });
  const bv = runTypeBVariants({ barsByCode, rowsByCode, nowMs, windowDays, thresholds, runDate, split });
  return { typeC: c, typeB: bv, rows: [...c.rows, ...bv.flatMap((x) => x.rows)] };
}

module.exports = {
  C_PROX_PIPS, C_FROM_HOUR, C_TO_HOUR, C_SCHEMES, C_TP_RULES, TIME_WINDOWS, OTHER_WINDOW, MIN_REACHED, B_ADR_PCTS, B_VARIANTS, FIRST_HALF, SECOND_HALF, PERIODS, SCOPES,
  isFx, makeSplit, makeRow, windowOfHour, nearestDaily, excursionOf, insideCloses, rowFromBacktest, createTradeCollector, closedOutsideTwice, filterOf, tp1TicksOf, fakeoutCloses, walkMarket, runTypeC, runTypeBVariants, runExplore, summarize, table,
};
