"use strict";
const csvio = require("./csvio");
const { jstIso } = require("./jst");
const { pairOf } = require("./pairs");
const B = require("./backtest");
const { SL_FLOOR_MODES, OBSTACLE_DEFS } = B;
const E = require("./explore");

/**
 * 手法探索（explore.js）の出力。
 *   tradesToCsv(rows)  … data/daytrade/backtest-trades-<実行日>.csv（1案1行）
 *   exploreMarkdown()  … data/daytrade/backtest-explore-<実行日>.md（数字だけ。『良い』『採用すべき』のような判定の言葉は書かない）
 * ライブの出力（plan.txt/json・log.csv・shadow-log.csv・通知）には一切つながない。口座番号・残高は入らない（入力にも無い）。
 */

// 固定小数。浮動小数点の誤差で -0.00 のようになる値は 0.00 にする
const fx = (v, d) => {
  if (v === null || v === undefined || !Number.isFinite(v)) return "";
  const s = v.toFixed(d);
  return /^-0(\.0+)?$/.test(s) ? s.slice(1) : s;
};
const hm = (ms) => (Number.isFinite(ms) ? jstIso(ms).slice(0, 16).replace("T", " ") : "");
const flag = (v) => (v === null || v === undefined ? "" : v ? 1 : 0);

// ---- 取引明細 CSV ----
// 見出しは既存の CSV と同じ英字（snake_case）。意味は data/daytrade/README.md の表。
const TRADE_COLUMNS = [
  ["run_date", (r) => r.run_date],
  ["plan_date", (r) => r.plan_date],
  ["half", (r) => r.half],
  ["weekday", (r) => r.weekday],
  ["slot", (r) => r.slot],
  ["symbol", (r) => r.symbol],
  ["setup", (r) => r.setup],
  ["variant", (r) => r.variant],
  ["scheme", (r) => r.scheme],
  ["atr_coef", (r) => fx(r.atr_coef, 1)],
  ["sl_floor", (r) => r.sl_floor],
  ["obstacle", (r) => r.obstacle],
  ["tp_rule", (r) => r.tp_rule],
  ["side", (r) => r.side],
  ["gen_time", (r) => hm(r.gen_ms)],
  ["entry_low", (r, d) => fx(r.entry_low, d)],
  ["entry_high", (r, d) => fx(r.entry_high, d)],
  ["worst_entry", (r, d) => fx(r.worst_entry, d)],
  ["sl", (r, d) => fx(r.sl, d)],
  ["tp", (r, d) => fx(r.tp, d)],
  ["sl_pips", (r) => fx(r.sl_pips, 2)],
  ["profit_pips", (r) => fx(r.profit_pips, 2)],
  ["plan_rr", (r) => fx(r.plan_rr, 2)],
  ["reached", (r) => r.reached],
  ["reached_time", (r) => (r.reached === "到達" ? hm(r.reached_ms) : "")],
  ["result", (r) => r.result],
  ["exit_time", (r) => (r.reached === "到達" ? hm(r.exit_ms) : "")],
  ["bars_held", (r) => (r.reached === "到達" ? r.bars_held : "")],
  ["same_bar", (r) => (r.reached === "到達" ? flag(r.same_bar) : "")],
  ["gap", (r) => (r.reached === "到達" ? flag(r.gap) : "")],
  ["pips_gross", (r) => fx(r.pips_gross, 2)],
  ["pips_net", (r) => fx(r.pips_net, 2)],
  ["cost_pips", (r) => fx(r.cost_pips, 1)],
  ["r_gross", (r) => fx(r.r_gross, 3)],
  ["r_net", (r) => fx(r.r_net, 3)],
  ["mae_pips", (r) => fx(r.mae_pips, 1)],
  ["mfe_pips", (r) => fx(r.mfe_pips, 1)],
  ["atr_pips", (r) => fx(r.atr_pips, 1)],
  ["vol", (r) => r.vol],
  ["nearest_level", (r) => r.nearest_level ?? ""],
  ["nearest_level_pips", (r) => fx(r.nearest_level_pips, 1)],
  ["level_pos", (r) => r.level_pos ?? ""],
  ["tokyo_high", (r, d) => fx(r.tokyo_high, d)],
  ["tokyo_low", (r, d) => fx(r.tokyo_low, d)],
  ["tokyo_range_pips", (r) => fx(r.tokyo_range_pips, 1)],
  ["tokyo_range_adr_pct", (r) => fx(r.tokyo_range_adr_pct, 1)],
  ["fakeout", (r) => (r.fakeout === undefined ? "" : r.fakeout)],
  ["fakeout_closes", (r) => (r.fakeout_closes === undefined ? "" : r.fakeout_closes)],
  ["fill_hour", (r) => (r.reached === "到達" ? r.fill_hour : "")],
  ["window", (r) => (r.reached === "到達" ? r.window : "")],
  ["cancelled_unreached", (r) => flag(r.cancelled_unreached)],
];
const TRADE_HEADER = TRADE_COLUMNS.map(([name]) => name);

function tradesToCsv(rows) {
  const lines = [TRADE_HEADER.join(",")];
  for (const r of rows) {
    const digits = pairOf(r.symbol).digits;
    lines.push(csvio.line(TRADE_COLUMNS.map(([, get]) => get(r, digits))));
  }
  return lines.join("\n") + "\n";
}

// ---- 要約 md ----
const INSUFFICIENT = "件数不足";
const pct = (v) => (v === null || v === undefined ? "" : `${(v * 100).toFixed(1)}%`);
const mdRow = (arr) => `| ${arr.join(" | ")} |`;
const mdTable = (head, body) => [mdRow(head), mdRow(head.map(() => "---")), ...body.map(mdRow)].join("\n");

// 到達が MIN_REACHED 件未満の区分は、件数だけ見せて、率・R・pips は出さない（『件数不足』）。件数そのもの（count: true の列）は常に出す
const count = (f) => Object.assign(f, { count: true });
function stat(s, cols) {
  const head = [s.n, s.reached];
  const lacking = s.insufficient || s.reached === 0;
  return [...head, ...cols.map((c) => (lacking && !c.count ? INSUFFICIENT : c(s)))];
}
const COLS = [
  (s) => pct(s.win_rate), (s) => s.tp1, (s) => s.sl, (s) => s.timeout, (s) => fx(s.sl_pips_avg, 1), (s) => fx(s.profit_pips_avg, 1),
  (s) => fx(s.real_r_gross_avg, 3), (s) => fx(s.real_r_net_avg, 3), (s) => fx(s.pips_gross_sum, 1), (s) => fx(s.pips_net_sum, 1), (s) => s.max_loss_streak,
];
const HEAD = ["案数", "到達", "勝率", "利確", "SL", "時間切れ", "SL幅平均(pips)", "利確幅平均(pips)", "実現R(グロス)", "実現R(コスト込)", "pips合計(グロス)", "pips合計(コスト込)", "最大連敗"];

const BASE_FLOOR = SL_FLOOR_MODES[0].code, BASE_OBS = OBSTACLE_DEFS[0].code; // ライブの規則（SL下限 (a)・障害 (a)）

const span = (h) => (h.days ? `${h.from}〜${h.to}、${h.days}日` : "日なし");
const periodLabel = (split, period) => period === "全期間" ? `全期間（${split.first.from}〜${split.second.to ?? split.first.to}、${split.days}日）` : period === E.FIRST_HALF ? `前半（${span(split.first)}）` : `後半（${span(split.second)}）`;
const select = (rows, ...preds) => rows.filter((r) => preds.every((p) => p(r)));

/**
 * 引数: {
 *   runDate, split（makeSplit の結果）, baseRows（既存の型A・型Bの取引明細。4方式すべて）, explore（runExplore の結果）,
 * }
 */
function exploreMarkdown({ runDate, split, baseRows, explore }) {
  const L = [];
  const cRows = explore.typeC.rows;
  const cs = explore.typeC.stats;
  L.push(`# 手法探索（バックテスト専用）（実行日 ${runDate}）`);
  L.push("");
  L.push("手法を探すための数字の一覧です。**本番（ライブの候補・log.csv・shadow-log.csv・通知）には一切つながっていません。** この表は数字だけを並べたもので、採否の判断は書いていません（判断は本人が、この表と2週間以上の前進検証で行います）。迷った点は `docs/daytrade-plan-impl-notes.md` の Q99〜（仮の読みで進めています）。");
  L.push("");
  L.push("## 読み方（先にここだけ）");
  L.push(`- 期間（計画日・平日 ${split.days}日）: 前半 ${split.first.from}〜${split.first.to}（${split.first.days}日）／後半 ${split.second.from}〜${split.second.to}（${split.second.days}日）。**どの数字も、全期間・前半・後半の3通りを出しています**（前半と後半で向きや大きさが違う数字は、期間による偏りの疑いがあります）。`);
  L.push(`- **${INSUFFICIENT}**: 到達（約定）が ${E.MIN_REACHED} 件に届かない区分は、案数・到達の件数だけを出して、率・R・pips は出していません（型Bの表の『だまし(件)』も件数なので出します）。`);
  L.push("- **コスト込み**: 『グロス』はコスト0、『コスト込』は1取引あたり往復コストを引いた値です（決済通貨が USD の銘柄＝EURUSD・GBPUSD・AUDUSD・NZDUSD・XAUUSD は 1.2 pips、それ以外は 1.6 pips。既存のバックテストと同じ [Q30]）。どちらも常に並べて出しています。");
  L.push("- 実現R＝損益÷SL幅（SL幅は約定価格からSLまで）。勝率＝利確先着÷到達（時間切れは勝ちに数えず、分母には入れる）。最大連敗は決済時刻順にコスト込pipsが負の連続（同じ決済時刻の取引は取引明細の行の順に並べるので、並び方で1〜2変わることがあります）。**SL幅平均・利確幅平均は、案数（到達しなかった案も含む）の平均**です（実現R・pips・勝率は到達した案だけ）。型Cはすべて到達なので同じです。**TP1 の勝率は、利確幅が小さい（コスト以下のものも含む）取引を勝ちに数える**ので、勝ちでもコスト込でマイナスになることがあります（コスト込の列で確認できます）。");
  L.push("- **為替（XAUUSD を除く）と XAUUSD は混ぜません**（別の表。『だましの有無』と『参考』の表は『スコープ』の列で別の行）。XAUUSD は 1pip＝0.1ドルで、pips の大きさも件数の偏りも別だからです。");
  L.push("- 約定の考え方はすべてH1足の高安だけの近似です（足の中の順序は分かりません。同じ足に SL と利確が両方入った足は SL 先として数える）。");
  L.push("");

  // ---- 型C ----
  L.push("## 型C『水準背負い』（仮の名前）");
  L.push("");
  L.push(`**定義（仮の読み。Q99〜）**: 毎時00分（JST ${E.C_FROM_HOUR}〜${E.C_TO_HOUR - 1}時。9時台は新規を出さない規則に従って除く）に、直前に確定したH1の終値を『今の価格』とし、価格が7本の日次レベル（Pivot・R1・R2・S1・S2・前日高値・前日安値）のどれかの手前 **${E.C_PROX_PIPS}pips 以内** にあるとき、そのレベルを背にする向きで成行で入る（売り＝レベルの下・買い＝レベルの上）。向きは既存の型Aと同じMTF（日足・週足・月足）の向きの条件。SL＝そのレベルの外側＋係数×ATR（係数 0.5＝A案、1.0＝B案）を 0.5pip 単位に丸める。利確は固定 10／15／20 pips と TP1（最初の障害の手前）をそれぞれ別に集計。同じ計画日・銘柄・向き・レベルの考えは1回だけ数える。RR・コスト上限・SL≥10pips の門は掛けない（探索用なので、全部を数える）。`);
  L.push("");
  L.push(`- 件数（この2行は全期間の合計。前半・後半の取引数は下の表の『案数』）: 評価 ${cs.evaluations}件（銘柄 × 毎時）＝ MTFの向きなし ${cs.noDirection}件 ＋ 近くにレベルなし ${cs.noNearLevel}件 ＋ 同じ考えの2回目以降（数えない） ${cs.duplicates}件 ＋ **考え ${cs.events}件**。評価の前に除いたもの: 新規を出さない時間（9時台） ${cs.blockedHour}件、直前の足が無い（休場） ${Object.values(cs.skipped).reduce((a, b) => a + b, 0)}件。`);
  L.push(`- 取引（考え × A案・B案 × 利確4通り）${cs.trades}件。TP1 を置けない（進行方向に障害なし／利確幅が0以下）ため数えなかった ${cs.tp1None}件、その時刻に始まる足が無い・有効期限までの足がなく数えなかった ${cs.noBars}件。`);
  L.push("");

  const ruleRows = [];
  for (const s of E.C_SCHEMES) for (const rule of E.C_TP_RULES) ruleRows.push({ s, rule, label: `${s.name}案（係数${s.k.toFixed(1)}）× ${rule.label}` });
  for (const [scopeName, inScope] of E.SCOPES) {
    L.push(`### 型C: 損切り係数 × 利確（${scopeName}）`);
    L.push("");
    const body = [];
    for (const g of ruleRows) for (const [period, inPeriod] of E.PERIODS) {
      const sel = select(cRows, (r) => r.scheme === g.s.name && r.tp_rule === g.rule.id, inScope, inPeriod);
      body.push([g.label, periodLabel(split, period), ...stat(E.summarize(sel), COLS)]);
    }
    L.push(mdTable(["条件", "期間", ...HEAD], body));
    L.push("");
  }

  for (const [scopeName, inScope] of E.SCOPES) {
    L.push(`### 型C: 時間帯別（約定した時刻・JST。${scopeName}）`);
    L.push("");
    const body = [];
    for (const w of E.TIME_WINDOWS) for (const g of ruleRows) for (const [period, inPeriod] of E.PERIODS) {
      const sel = select(cRows, (r) => r.window === w.label && r.scheme === g.s.name && r.tp_rule === g.rule.id, inScope, inPeriod);
      body.push([w.label, g.label, periodLabel(split, period), ...stat(E.summarize(sel), COLS)]);
    }
    L.push(mdTable(["時間帯", "条件", "期間", ...HEAD], body));
    L.push("");
  }

  // ---- 型B ----
  L.push("## 型B『だまし』を除く試算（ライブの規則に条件を足した場合の比較）");
  L.push("");
  L.push("既存の型B（SL下限 (a)・障害 (a)＝ライブの規則）と、次の条件を足した場合を、A案・B案の別に並べます。条件に合わない候補は『無かったこと』にして、同じ手順で最後まで流した結果です（同じ計画日・銘柄・向きの別の版が代わりに通ることがあります）。");
  for (const v of E.B_VARIANTS) L.push(`- ${v.label}（\`${v.id}\`）`);
  L.push("- 『だまし』＝約定してから SL までの間に、H1の終値が東京レンジの内側へ戻った足が1本でもあった（売り＝終値がレンジ安値以上、買い＝終値がレンジ高値以下）。終値は足の終わりに確定するので、SL・利確で決済した足の終値は『間』に入れず、約定した足から決済の1つ手前の足までを数えます（SL が約定した足で当たれば0本）。時間切れは最終足まで。到達した案のうち、だましがあった案の数と割合を『だまし』列に出しています。");
  L.push("");
  const bBase = select(baseRows, (r) => r.setup === "B", (r) => r.sl_floor === BASE_FLOOR && r.obstacle === BASE_OBS);
  const conds = [{ id: "base", label: "現行の型B", rows: bBase }, ...explore.typeB.map((x) => ({ id: x.variant.id, label: x.variant.label, rows: x.rows }))];
  const bHead = ["案数", "到達", "だまし(件)", "だまし(割合)", "勝率", "利確", "SL", "時間切れ", "実現R(グロス)", "実現R(コスト込)", "pips合計(グロス)", "pips合計(コスト込)"];
  const bCols = [count((s) => s.fakeouts), (s) => pct(s.fakeout_rate), (s) => pct(s.win_rate), (s) => s.tp1, (s) => s.sl, (s) => s.timeout, (s) => fx(s.real_r_gross_avg, 3), (s) => fx(s.real_r_net_avg, 3), (s) => fx(s.pips_gross_sum, 1), (s) => fx(s.pips_net_sum, 1)];
  const withFake = (rows) => {
    const s = E.summarize(rows);
    const filled = rows.filter((r) => r.reached === "到達");
    s.fakeouts = filled.filter((r) => r.fakeout === 1).length;
    s.fakeout_rate = filled.length ? s.fakeouts / filled.length : null;
    return s;
  };
  for (const [scopeName, inScope] of E.SCOPES) {
    L.push(`### 型B: 条件の比較（${scopeName}）`);
    L.push("");
    const body = [];
    for (const c of conds) for (const sch of ["A", "B"]) for (const [period, inPeriod] of E.PERIODS) {
      const sel = select(c.rows, (r) => r.scheme === sch, inScope, inPeriod);
      body.push([c.label, `${sch}案`, periodLabel(split, period), ...stat(withFake(sel), bCols)]);
    }
    L.push(mdTable(["条件", "案", "期間", ...bHead], body));
    L.push("");
  }
  L.push("### 型B（現行）を『だまし』の有無で分けた表（到達した案だけ）");
  L.push("");
  {
    const body = [];
    for (const [scopeName, inScope] of E.SCOPES) for (const sch of ["A", "B"]) for (const [fk, fl] of [[0, "だましなし"], [1, "だましあり"]]) for (const [period, inPeriod] of E.PERIODS) {
      const sel = select(bBase, (r) => r.scheme === sch && r.reached === "到達" && r.fakeout === fk, inScope, inPeriod);
      body.push([scopeName, `${sch}案`, fl, periodLabel(split, period), ...stat(E.summarize(sel), COLS)]);
    }
    L.push(mdTable(["スコープ", "案", "区分", "期間", ...HEAD], body));
    L.push("");
  }

  // ---- 参考 ----
  L.push("## 参考: 既存の型A・型B（ライブの規則 ＝ SL下限 (a)・障害 (a)）");
  L.push("");
  L.push("探索の数字と並べて読むための参考です（既存の `backtest-<日付>.md` と同じ規則・同じ数字。期間で分けて、件数不足の印を付けただけです）。");
  L.push("");
  {
    const body = [];
    for (const setup of ["A", "B"]) for (const [scopeName, inScope] of E.SCOPES) for (const sch of ["A", "B"]) for (const [period, inPeriod] of E.PERIODS) {
      const sel = select(baseRows, (r) => r.setup === setup && r.scheme === sch && r.sl_floor === BASE_FLOOR && r.obstacle === BASE_OBS, inScope, inPeriod);
      body.push([`型${setup}`, scopeName, `${sch}案`, periodLabel(split, period), ...stat(E.summarize(sel), COLS)]);
    }
    L.push(mdTable(["型", "スコープ", "案", "期間", ...HEAD], body));
    L.push("");
  }

  // ---- 条件と限界 ----
  L.push("## 条件と限界");
  L.push("- データ: H1足の履歴（`data/history`）と日足（`data/mtf`）。新しい銘柄は足していない（既存の10銘柄だけ）。");
  L.push(`- 履歴の範囲・ボラ状態の閾値・H1履歴の品質は、同じ実行日の \`backtest-${runDate}.md\` と同じです（ここには重ねて書きません）。`);
  L.push("- 型Cは成行（直前のH1の終値で約定）の探索用の定義で、ライブの型A・型Bの『Entry帯に届いたら約定』とは約定の仕組みが違います。型A・型Bとの数字の直接の比較は、この違いを含めて読みます。");
  L.push("- 型Cで同じ日・銘柄の違う水準や、同じ水準の逆向きの考えは、別の取引として数えています（重なっている取引があります）。取引どうしは独立ではないので、件数をそのまま『独立な標本の数』として読めません。");
  L.push("- MAE・MFE（取引明細の mae_pips・mfe_pips）は、約定した足から決済した足までのH1足の高安を使った近似です。決済した足は足全体を使うので、SLや利確を超えた値になることがあります。");
  L.push("- 『だまし』・最も近い日次レベルの距離は、約定価格（最悪Entry）から測っています。");
  L.push("- 為替の pips とXAUUSD の pips（0.1ドル）は別の単位です。表で分けています。型Cの固定幅（10／15／20pips）・近接（5pips）は XAUUSD では 1〜2ドル・0.5ドルになり、ATR から決まる SL 幅（係数×ATR。この表の SL幅平均では百前後〜百数十pips＝10ドル前後〜十数ドル）に比べて極端に小さい固定幅になります。XAUUSD の型C の表は、この定義のままの数字で、為替と同じ読み方はできません。");
  L.push("- 型Bの試算は、ライブの規則（SL下限 (a)・障害 (a)）のまま条件を足しているので、もともとの案数が少なく（A案・B案とも年に十数〜二十数件）、条件を足すとさらに減ります。件数が足りない区分は件数不足と表示します。");
  L.push("");
  return L.join("\n");
}

/**
 * 既存のバックテスト（4方式）を取引明細つきで1回走らせ、探索（型C・型Bの試算）まで続けて、出力の文字列を作る。
 * CLI（scripts/daytrade-backtest.js）と試験（ゴールデン）が同じ関数を使う。explore=false なら探索を走らせず、取引明細は既存の型A・型Bだけ（md は null）。
 * 既存の集計（records・stats・statsByMode）は、取引明細の集め役（onTrade）をつけても変わらない（backtest.js の差し込み口は読むだけ）。
 */
function runWithExplore({ barsByCode, rowsByCode, nowMs, windowDays = 365, thresholds, explore = true, onProgress }) {
  const dates = B.planDates(nowMs, windowDays);
  const split = E.makeSplit(dates);
  const runDate = jstIso(nowMs).slice(0, 10);
  const col = E.createTradeCollector({ runDate, split });
  const bt = B.runBacktestModes({ barsByCode, rowsByCode, nowMs, windowDays, thresholds, onTrade: col.onTrade });
  const ex = explore ? E.runExplore({ barsByCode, rowsByCode, nowMs, windowDays, thresholds, runDate, split, onProgress }) : null;
  const tradeRows = [...col.rows, ...(ex ? ex.rows : [])];
  return {
    ...bt, runDate, split, baseRows: col.rows, explore: ex, tradeRows, tradesCsv: tradesToCsv(tradeRows),
    md: ex ? exploreMarkdown({ runDate, split, baseRows: col.rows, explore: ex }) : null,
  };
}

module.exports = { fx, runWithExplore, TRADE_COLUMNS, TRADE_HEADER, tradesToCsv, exploreMarkdown, INSUFFICIENT };
