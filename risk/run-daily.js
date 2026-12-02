"use strict";

/**
 * 取引可否の指標（自前の定義）の更新。仕様は risk/SPEC.md。いまは VIX 順位・イベント警戒・米国債の値動き（MOVE の代わり。
 * キーは trial.rates_vol）。3つとも swing-flow の記事（scripts/risk_self.py）が 2026-11-06 から使っている（SPEC 7-1）。
 *
 *   node risk/run-daily.js               VIX・米国債の値動きを取得し、イベント警戒を数え直して data/risk.json を更新する（常に取得）
 *   node risk/run-daily.js --if-stale    VIX が最新で、イベント警戒も今日の分で、米国債の値動きの取り直しも要らなければ、何もせず終了
 *                                        （risk.yml の schedule・workflow_run 用）。VIX が最新なら Cboe へは接続しない。
 *                                        米国債の値動きは、新しい米国の営業日の値が出たはずのときに取る（その日付ごとに3回まで。SPEC 10-1）。
 *                                        待っている日の値が記事に使えないとき（3回取りに行っても無い、または値が無い・2営業日以上古い）は、
 *                                        generation.warnings に知らせを入れ、取りに行ったその実行を赤くする（SPEC 10-3）
 *   node risk/run-daily.js --check-fresh 外部へ接続せず、risk.json が「いま」最新か確かめる（古ければ終了コード1）
 *   --data-dir <dir>                     risk.json を置く場所（既定は data/。PR の試験で実データを取得して見るときに使う）
 *
 * VIX の取得先は Cboe 公式の VIX_History.csv だけ（FRED は使わない。SPEC 2節）。予定表は risk/events.csv。
 * 書くのは data/risk.json だけ。既存の fetch.js・intraday.js・rates/・mtf/ のファイルには触れない。
 */
const fs = require("fs");
const path = require("path");
const cfg = require("./config");
const { parseVixCsv } = require("./lib/parse");
const { vixSnapshot } = require("./lib/calc");
const { isOpen, missingOpenDays, expectedLatest } = require("./lib/calendar");
const { httpGet } = require("./lib/http");
const ev = require("./lib/events");
const trialLib = require("./lib/trial");
const ratesCfg = require("../rates/config");
const ratesCal = require("../rates/lib/calendar");
const view = require("./lib/view");
const { toJstIso, nyWallMs, isoDate, addDays, parseUtcDatetime } = require("../mtf/lib/ny-time");

const DATA_DIR = path.join(__dirname, "..", "data");
const EVENTS_PATH = path.join(__dirname, "events.csv");
const DAY = 86400000;

function readJson(p) {
  if (!fs.existsSync(p)) return null;
  try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return null; }
}

// 内容の比較用（取得の時刻などの毎回変わる項目を除く）。同じ内容なら書き込まず、コミットも作らない
function stable(doc) {
  const c = JSON.parse(JSON.stringify(doc));
  delete c.as_of;
  if (c.vix && c.vix.source) { delete c.vix.source.fetched_at; delete c.vix.source.last_modified; }
  if (c.generation) delete c.generation.run_url;
  return JSON.stringify(c);
}

// ---- VIX の取得・計算（SPEC 2〜4節）----
async function fetchVix({ nowMs, fetchImpl, sleep, prevVix }) {
  let fetched, parsed;
  try {
    fetched = await httpGet(cfg.VIX.url, { label: "cboe:VIX_History.csv", fetchImpl, sleep });
  } catch (e) {
    return { error: `VIX：Cboe の VIX_History.csv を取得できませんでした: ${e.message}` };
  }
  try {
    parsed = parseVixCsv(fetched.text);
  } catch (e) {
    return { error: `VIX：Cboe の VIX_History.csv の形式が想定と違います: ${e.message}` };
  }
  const nyToday = isoDate(nyWallMs(nowMs));
  const lastRow = parsed.rows[parsed.rows.length - 1].date;
  if (lastRow > nyToday) return { error: `VIX：最新の行の日付 ${lastRow} が、米東部の今日（${nyToday}）より先です` };
  // 期待する最新日（米東部18:00を過ぎた営業日）より新しい行は、取引時間中の途中の値かもしれないので使わない（SPEC 4節）
  const expected = expectedLatest(nowMs, { readyMin: cfg.READY_ET_MIN, extraClosed: cfg.EXTRA_CLOSED_DATES });
  // 休場日の行は excluded_closed_days の方に載せる（同じ日を2つの欄に重ねない）
  const unconfirmed = parsed.rows.filter((r) => r.date > expected && isOpen(r.date, cfg.EXTRA_CLOSED_DATES)).map((r) => r.date);
  // NYSE の休場日の行は使わない（SPEC 3節。順位は NYSE の営業日で数える定義。Cboe のファイルには米国の祝日にも行がある）
  const openRows = parsed.rows.filter((r) => r.date <= expected && isOpen(r.date, cfg.EXTRA_CLOSED_DATES));
  const snap = vixSnapshot(openRows, cfg.VIX);
  if (snap.error) return { error: `VIX：${snap.error}` };
  // 配信元から古い版のファイルが返ることがある（2026-10-30、Last-Modified が 01:31→01:10 GMT に戻った）。
  // 前回より古い日付には戻さず、前回の値を残す（SPEC 4節）
  if (prevVix && typeof prevVix.date === "string" && snap.date < prevVix.date) {
    // 文に Last-Modified を入れない（古い版が続くと文が毎回変わり、risk.json のコミットが増えるため）
    return { keepPrev: `VIX：取得したファイルの最新日（${snap.date}）が前回（${prevVix.date}）より古いため、前回の値を残しました（配信元の古い版の可能性）` };
  }

  // 確認（止めはしないが、記録して気づけるようにする）
  const warnings = [];
  if (parsed.skipped.length) {
    warnings.push(`VIX：順位に使わない古い行のうち${parsed.skipped.length}行を、形式の問題で飛ばしました（最初の1件：${parsed.skipped[0]}）`);
  }
  const windowDates = openRows.slice(-cfg.VIX.window).map((r) => r.date);
  const gaps = missingOpenDays(windowDates, cfg.EXTRA_CLOSED_DATES);
  if (gaps.length) warnings.push(`VIX：順位の範囲（${snap.window_start}〜${snap.date}）に、開いているはずなのに行が無い日があります：${gaps.join("、")}`);
  // 除いた休場日の行（順位の範囲の期間内）。想定どおりの動きなので警告にはしない
  const excludedClosedDays = parsed.rows.filter((r) => !isOpen(r.date, cfg.EXTRA_CLOSED_DATES) && r.date >= snap.window_start).map((r) => r.date);
  const { history, ...rest } = snap;
  return {
    vix: {
      ...rest,
      excluded_closed_days: excludedClosedDays,
      unconfirmed_rows_ignored: unconfirmed,
      warnings,
      source: { url: cfg.VIX.url, last_modified: fetched.lastModified, fetched_at: toJstIso(nowMs) },
      history,
    },
  };
}

// ---- 米国債の値動き（MOVE の代わり。SPEC 10節）----
// キーの trial は、導入したとき（2026-11-02）の試し運転の名残。swing-flow の記事が 2026-11-06 から使っているため、
// キー名は変えない（変えると記事の作成が止まる。SPEC 7-1）
const TRIAL_NOTE = "rates_vol は米国債の値動き（MOVE の代わり）。swing-flow の記事が 2026-11-06 から使っている（scripts/risk_self.py。risk/SPEC.md 7-1・10節）。キーの trial は導入時の試し運転の名残で、名前は変えない。";

function mergeByDate(...lists) {
  const m = new Map();
  for (const rows of lists) for (const r of rows) m.set(r.date, r);
  return [...m.values()].sort((a, b) => (a.date < b.date ? -1 : 1));
}

// 米国債の値動きの計算に必要な行の数：最初の値に lookback＋1行、順位に window 個、履歴に historyN−1 個を足す
function ratesVolRowsNeeded(R) { return R.lookback + R.window + R.historyN - 1; }

// prevRatesVol：前回の正しい値。取得に失敗したときは、これを残して last_error を付ける（記事は last_error を警告として表示し、
// 日付で使えるかを決める。SPEC 7-1）
async function fetchTrial({ nowMs, fetchImpl, sleep, attempts, attemptsFor, prevRatesVol, log = () => {} }) {
  const T = cfg.TRIAL, R = T.ratesVol;
  const out = { note: TRIAL_NOTE, fetched_at: toJstIso(nowMs), attempts, attempts_for: attemptsFor, rates_vol: null, warnings: [] };

  // ② MOVE の代わり：米国債の金利の実際の値動きの大きさ。今年から1年ずつさかのぼり、足りたら止める（最大4年分）。
  // 年ごとのCSVを使い、取れない・読めない・足りないときは同じ財務省の年ごとのXMLで同じ年数をそろえ直す
  // （両方だめなら失敗。SPEC 10-1・10-3）。
  try {
    const nyDate = isoDate(nyWallMs(nowMs));
    const nyYear = Number(nyDate.slice(0, 4));
    const prevGood = prevRatesVol && !prevRatesVol.error && typeof prevRatesVol.date === "string" ? prevRatesVol : null;
    // 年初：米東部の1月で、今年の行をまだ一度も得ていない（前回の値が去年の日付、または前回の値が無い）間だけ、
    // 今年のファイルの404・空の本文を「行はまだ無い」として前の年へ進む。今年の行を得た後や、1月以外の404・空は失敗
    const yearNotStarted = nyDate.slice(5, 7) === "01" && !(prevGood && prevGood.date >= `${nyYear}-01-01`);
    const KIND = {
      csv: { url: R.csvUrl, parse: trialLib.parseParYieldCsv },
      xml: { url: R.xmlUrl, parse: trialLib.parseParYieldXml },
    };
    const cache = new Map(); // 同じ実行で同じファイルを2度取らない（CSVの代わりにXMLへ切り替えるとき）
    const readYear = async (kind, y) => {
      const key = `${kind}:${y}`;
      if (cache.has(key)) return cache.get(key);
      const lenient = yearNotStarted && y === nyYear;
      let part;
      try {
        const r = await httpGet(KIND[kind].url(y), { label: `treasury:${kind}:${y}`, fetchImpl, sleep, ...T.http });
        part = KIND[kind].parse(r.text, R.tenors, { allowEmpty: lenient });
      } catch (e) {
        if (!(lenient && e.status === 404)) throw e;
        part = [];
      }
      cache.set(key, part);
      return part;
    };
    let yearStartLogged = false; // 年初のログは、CSV・XMLのどちらで前の年へ進んでも1回だけ出す
    const readSeries = async (kind) => {
      let rows = [];
      for (let y = nyYear; y >= nyYear - 3; y--) {
        const part = await readYear(kind, y);
        if (y === nyYear && yearNotStarted && !part.length) {
          if (kind === "csv") {
            // 今年のCSVが無いとき、同じ年のXMLに行があれば、年初ではなくCSVだけの不具合（XMLへ切り替える）
            let xmlRows = [];
            try { xmlRows = await readYear("xml", y); } catch { /* XMLも確かめられない：年初として続ける */ }
            if (xmlRows.length) throw new Error(`財務省CSV: ${y}年の行がありません（同じ年のXMLにはあります）`);
          }
          if (!yearStartLogged) {
            log(`  米国債の値動き: 財務省の${y}年のファイルはまだありません（年初のため、前の年から計算します）`);
            yearStartLogged = true;
          }
        }
        rows = mergeByDate(part, rows);
        if (rows.filter((x) => R.tenors.every((t) => Number.isInteger(x.bp[t]))).length >= ratesVolRowsNeeded(R)) break;
      }
      const snap = trialLib.rankSnapshot(trialLib.realizedVolSeries(rows, R.tenors, R.lookback),
        { window: R.window, thresholdPct: R.thresholdPct, historyN: R.historyN, keepValue: true });
      if (snap.error) throw new Error(snap.error);
      // 米東部の今日より先の日付の値は使わない（ファイルの誤り。VIX と同じ扱い）
      if (snap.date > nyDate) {
        throw new Error(`取得したファイルの最新日 ${snap.date} が、米東部の今日（${nyDate}）より先です（ファイルの誤りの可能性）`);
      }
      // 前回の正しい値より古い日付に戻ることはしない（ファイルの欠け・取得先の変更など。前回の値を残して last_error）。
      // ただし前回の値の日付が米東部の今日より先（誤った値）なら、比べずに置き換える（手動の実行で直せるように）
      if (prevGood && prevGood.date <= nyDate && snap.date < prevGood.date) {
        throw new Error(`取得したファイルの最新日 ${snap.date} が、前回の値の日付 ${prevGood.date} より古い（ファイルの欠け・取得先の変更の可能性）`);
      }
      return snap;
    };
    let snap, csvError = null;
    try {
      snap = await readSeries("csv");
    } catch (e) {
      csvError = e.message;
      try {
        snap = await readSeries("xml");
      } catch (e2) {
        throw new Error(`CSV=${csvError}／XML=${e2.message}`);
      }
    }
    if (csvError) out.warnings.push(`米国債の値動き：財務省のCSVを取得できず、同じ財務省のXMLの値を使いました（${csvError}）`);
    out.rates_vol = { ...snap, unit: "bp", lookback: R.lookback, tenors: R.tenors, source: R.pageUrl,
      // XMLの値を使ったときだけ、その印とCSVの失敗の理由を残す（ふだんの形は変えない）
      ...(csvError ? { source_format: "xml", csv_error: csvError } : {}) };
  } catch (e) {
    const msg = `米国債の値動き：${e.message}`;
    out.warnings.push(msg);
    if (prevRatesVol && !prevRatesVol.error && typeof prevRatesVol.date === "string") {
      const { stale, last_error, ...keep } = prevRatesVol;
      out.rates_vol = { ...keep, last_error: msg };
    } else {
      out.rates_vol = { error: msg };
    }
  }

  // 古さの確認（止めはしない）。取得先のファイルが更新されていないことに気づけるように
  const today = ev.jstDate(nowMs);
  const ageDays = (d) => (Date.parse(`${today}T00:00:00Z`) - Date.parse(`${d}T00:00:00Z`)) / 86400000;
  const x = out.rates_vol;
  if (x && !x.error && ageDays(x.date) > T.staleDays) {
    x.stale = true;
    out.warnings.push(`米国債の値動き：最新の値が ${x.date} で、${T.staleDays}日より古くなっています（取得先のファイルが更新されていない可能性）`);
  }
  return out;
}

// 回数を数える区切り：待っている米国の日付（"us:YYYY-MM-DD"。米東部18:30を過ぎた、米国債市場の最新の営業日）。
// 決められないとき（休みが長く続いたときなど）は日本時間の日付（"jst:YYYY-MM-DD"）
// keepUncertain：開くか前もって決まらない日（値が無い）を、24時間たっても飛ばさない（記事側の risk_self.py と同じ待ち方。知らせの判定用）
function trialTarget(prevTrial, nowMs, { keepUncertain = false } = {}) {
  const rv = prevTrial && prevTrial.rates_vol;
  try {
    const known = new Set(((rv && Array.isArray(rv.history)) ? rv.history : []).map((h) => h.date));
    return `us:${ratesCal.expectedUsLatest(nowMs, known, {
      readyMin: ratesCfg.US_READY_ET_MIN,
      uncertainClosedAfterHours: keepUncertain ? Infinity : ratesCfg.UNCERTAIN_US_CLOSED_AFTER_HOURS,
    })}`;
  } catch {
    return `jst:${ev.jstDate(nowMs)}`;
  }
}

// 同じ区切り（target）の中で、すでに何回取りに行ったか。回数が壊れていれば1回とみなす
function trialAttemptsSoFar(prevTrial, target) {
  if (!prevTrial || prevTrial.attempts_for !== target) return 0;
  return Number.isInteger(prevTrial.attempts) && prevTrial.attempts > 0 ? prevTrial.attempts : 1;
}

// 米国債の値動きを取り直すか（SPEC 10-1）。
//   まだ一度も取っていない → 取る
//   待っている米国の日付で maxFetchesPerTarget 回取った、または前回から60分たっていない → 取らない
//   前回の取得に失敗した（error・last_error）、または待っている米国の日付の値が無い → 取る
// 新しい値が出ない日（週末・米国債市場の休日）は取りに行かない
function trialNeedsRefresh(prevTrial, nowMs) {
  if (!prevTrial || !prevTrial.fetched_at) return true;
  const fetchedMs = Date.parse(prevTrial.fetched_at);
  if (!Number.isFinite(fetchedMs)) return true;
  const target = trialTarget(prevTrial, nowMs);
  if (trialAttemptsSoFar(prevTrial, target) >= cfg.TRIAL.maxFetchesPerTarget) return false;
  if (nowMs - fetchedMs < cfg.TRIAL.minRefetchMinutes * 60000) return false;
  const rv = prevTrial.rates_vol;
  if (!rv || rv.error || rv.last_error || typeof rv.date !== "string") return true;
  if (target.startsWith("us:")) return rv.date < target.slice(3);
  // 待っている日付を決められないときは、日本時間の1日1回
  return prevTrial.attempts_for !== target;
}

// 米国債市場の、その日の前の営業日。swing-flow の risk_self.py の previous_bond_day と同じ規則
// （休場〈closed〉は飛ばし、開くか前もって決まらない日〈uncertain〉はそのまま返す）
function previousBondDay(date) {
  let d = addDays(date, -1);
  for (let i = 0; i < 14 && ratesCal.usClosure(d) === "closed"; i++) d = addDays(d, -1);
  return d;
}

// 取りに行った時刻（trial.fetched_at）が、米国のその日の公表の時刻（米東部18:30）の1時間後より後か（risk_self.py と同じ）
function fetchedAfterPublished(fetchedAt, usDate) {
  const f = Date.parse(fetchedAt || "");
  if (!Number.isFinite(f)) return false;
  return nyWallMs(f) >= parseUtcDatetime(usDate) + (ratesCfg.US_READY_ET_MIN + 60) * 60000;
}

const RATES_ALERT_PREFIX = "米国債の値動き：";

// 米国債の値動きが記事に使えない・待っている日の値が無いときの知らせ（SPEC 10-3。2026-12-02 ユーザー決定）。無ければ null。
//   待っている米国の日付 E は、記事側（risk_self.py の previous_bond_day）と同じく、開くか前もって決まらない日を
//   24時間たっても飛ばさない（取りに行く区切りの trialTarget は24時間で前の営業日へ移る。移った後は、E のための
//   取り直しは使い切ったとみなす）。
//   第2段階（取り直しの回数を待たない）：値が無い（error）、または E の1つ前の営業日より古い
//     （記事は --use-latest でも作れない。1つ前が開くか決まらない日で値が無いときは、もう1つ前まで許す。risk_self.py と同じ）
//   第1段階：E のために maxFetchesPerTarget 回取りに行っても、E の値が無い（取得の失敗も、取れたが E の行が無いのも同じ）。
//     ただし E が開くか決まらない日で、公表の時刻の1時間後より後に取りに行っていて last_error も無く、値が E の1つ前の
//     営業日なら、休場だったとみなして知らせない（risk_self.py と同じ）
// risk.json の状態と、いまの時刻（E）だけから決める（同じなら同じ文。作り直しても文が変わらず、コミットが増えない）
function ratesVolAlert(trial, nowMs, target = trialTarget(trial, nowMs, { keepUncertain: true })) {
  const rv = trial && trial.rates_vol;
  if (!rv || rv.error || typeof rv.date !== "string") {
    const why = rv && rv.error ? String(rv.error).replace(/^米国債の値動き：/, "") : "trial.rates_vol がありません";
    return { stage: 2, message: `${RATES_ALERT_PREFIX}値がありません（${why}）。記事（swing-flow）は米国債の値動きの行を作れません。Risk Metrics を手動で実行して確かめてください` };
  }
  const attempts = trialAttemptsSoFar(trial, target);
  // 取りに行く区切りが、開くか決まらない E を24時間待ったあと前の営業日へ移ったか
  const movedOn = target.startsWith("us:") && target !== trialTarget(trial, nowMs);
  const exhausted = attempts >= cfg.TRIAL.maxFetchesPerTarget || movedOn;
  if (!target.startsWith("us:")) {
    // 待っている米国の日付を決められないとき（ふつうは起きない）：日本時間の日付ごとの回数を使い切っても失敗しているときだけ
    return exhausted && rv.last_error
      ? { stage: 1, message: `${RATES_ALERT_PREFIX}待っている米国の日付を決められず、日本時間 ${target.slice(4)} の分として${attempts}回取りに行っても取得に失敗しています（最新は ${rv.date}）。Risk Metrics を手動で実行して確かめてください` }
      : null;
  }
  const expected = target.slice(3);
  if (rv.date >= expected) return null;
  let oldest = previousBondDay(expected);
  if (ratesCal.usClosure(oldest) === "uncertain" && rv.date < oldest) oldest = previousBondDay(oldest);
  if (rv.date < oldest) {
    return { stage: 2, message: `${RATES_ALERT_PREFIX}値が ${rv.date} 分までで、待っている米国 ${expected} の値も、記事が --use-latest で使える ${oldest} の値もありません。記事（swing-flow）は米国債の値動きの行を作れません。Risk Metrics を手動で実行して確かめてください` };
  }
  if (!exhausted) return null;
  if (ratesCal.usClosure(expected) === "uncertain" && rv.date === previousBondDay(expected) && !rv.last_error
    && fetchedAfterPublished(trial.fetched_at, expected)) return null;
  const why = rv.last_error ? "直近の取得は失敗" : "取得はできたが、その日の行が無い";
  if (movedOn) {
    return { stage: 1, message: `${RATES_ALERT_PREFIX}待っている米国 ${expected}（開くか前もって決まらない日）の値が、公表の時刻から24時間たっても入っていません（最新は ${rv.date}。${why}）。記事（swing-flow）は休場とみなさず、--use-latest を付けると ${rv.date} の値を使います。Risk Metrics を手動で実行して確かめてください` };
  }
  return { stage: 1, message: `${RATES_ALERT_PREFIX}待っている米国 ${expected} の値が、${attempts}回取りに行っても入っていません（最新は ${rv.date}。${why}）。記事（swing-flow）は --use-latest を付けると ${rv.date} の値を使います。Risk Metrics を手動で実行して確かめてください` };
}

// ---- イベント警戒（SPEC 5節。外部へは接続しない）----
function computeEvent(nowMs, eventsText) {
  try {
    const rows = ev.parseEventsCsv(eventsText);
    const event = ev.eventLevel(rows, nowMs, { calendarSha: ev.sha256(eventsText) });
    const warnings = [];
    if (event.reason) warnings.push(`イベント警戒：${event.reason}`);
    const left = Date.parse(event.calendar.coverage_until_jst) - nowMs;
    if (left < cfg.EVENT.coverageWarnDays * DAY) {
      warnings.push(`イベント警戒：予定表（risk/events.csv）が ${event.calendar.coverage_until_jst} で終わります。各公式サイトの次の年の日程で更新してください`);
    }
    return { event: { ...event, warnings } };
  } catch (e) {
    return {
      event: { level: "unknown", base_jst: ev.toJstIso(ev.baseMsOf(nowMs)), reason: `予定表を読めません: ${e.message}`, warnings: [] },
      error: `イベント警戒：予定表（risk/events.csv）を読めません: ${e.message}`,
    };
  }
}

async function run({
  argv = process.argv.slice(2), nowMs = Date.now(), fetchImpl, sleep, dataDir = DATA_DIR, eventsPath = EVENTS_PATH,
  log = console.log, env = process.env,
} = {}) {
  const ifStale = argv.includes("--if-stale"), checkFresh = argv.includes("--check-fresh");
  const riskPath = path.join(dataDir, "risk.json");
  const prev = readJson(riskPath);
  const vixState = view.evaluateVix(prev, nowMs);

  // ---- 外部へ接続しない確認 ----
  if (checkFresh) {
    const e = view.evaluateEvent(prev, nowMs);
    const label = { ok: "OK", pending: "PENDING", stale: "STALE" };
    log(`${label[vixState.state]}: ${vixState.reasons.join("／") || `VIX は ${prev.vix.date} まで（最新）`}`);
    log(`${label[e.state]}: ${e.reasons.join("／") || `イベント警戒は ${prev.event.base_jst} 基準（今日の分）`}`);
    const t = prev && prev.trial;
    const tline = (k, nm) => (!t || !t[k] ? `${nm} なし` : t[k].error ? `${nm} 取得失敗`
      : `${nm} ${t[k].date} 順位${t[k].rank_pct}%${t[k].last_error ? "（直近の取得は失敗。前回の値）" : ""}${t[k].stale ? "（古い）" : ""}`);
    // 米国債の値動きの知らせは表示だけ（終了コードには入れない。起動のたびに赤くならないように。SPEC 10-3）
    const alert = ratesVolAlert(t, nowMs);
    log(`米国債の値動き（記事に使用。キーは trial.rates_vol）: ${tline("rates_vol", "米国債の値動き")}${alert ? `／要確認：${alert.message.slice(RATES_ALERT_PREFIX.length)}` : ""}`);
    return vixState.state === "stale" || e.state === "stale" ? 1 : 0;
  }

  const { event, error: eventError } = computeEvent(nowMs, fs.readFileSync(eventsPath, "utf8"));
  // 前回の記録に失敗が残っているときは、スキップせずに作り直す（失敗の記録が、その日のうち残り続けないように）
  const prevErrors = prev && prev.generation && Array.isArray(prev.generation.errors) ? prev.generation.errors : [];
  const prevTrial = prev && prev.schema === view.SCHEMA ? prev.trial ?? null : null;
  const trialRefresh = !ifStale || trialNeedsRefresh(prevTrial, nowMs);
  // 米国債の値動きの知らせ（generation.warnings）が、いまの状態と合っているか（時刻が進んで待つ日付が変わったときなど、
  // 取りに行かなくても知らせが付く・消えることがある。そのときはスキップせずに作り直す）
  const prevWarnings = prev && prev.generation && Array.isArray(prev.generation.warnings) ? prev.generation.warnings : [];
  const alertNow = prevTrial ? ratesVolAlert(prevTrial, nowMs) : null;
  const alertInSync = alertNow ? prevWarnings.includes(alertNow.message) : !prevWarnings.some((w) => String(w).startsWith(RATES_ALERT_PREFIX));
  // trial.note が今の文でなければ（この版より前に書いた risk.json）、取りに行かずに作り直す
  const noteInSync = !prevTrial || prevTrial.note === TRIAL_NOTE;
  if (ifStale && vixState.state === "ok" && prevErrors.length === 0 && prev.event && JSON.stringify(prev.event) === JSON.stringify(event) && !trialRefresh && alertInSync && noteInSync) {
    log("VIX は最新、イベント警戒も今日の分のためスキップ。外部へは接続していません");
    return 0;
  }

  const errors = [], fetchNotes = [];
  let vix = prev && prev.schema === view.SCHEMA ? prev.vix ?? null : null;
  if (!ifStale || vixState.state !== "ok") {
    if (ifStale) log(`VIX の取得が必要（${vixState.reasons.join("／")}）`);
    const r = await fetchVix({ nowMs, fetchImpl, sleep, prevVix: vix });
    if (r.error) { errors.push(r.error); log(`NG: ${r.error}（VIX は前回の値のまま）`); }
    else if (r.keepPrev) { fetchNotes.push(r.keepPrev); log(r.keepPrev); }
    else vix = r.vix;
  }
  if (eventError) { errors.push(eventError); log(`NG: ${eventError}`); }
  // 米国債の値動き（記事に使用。キーは trial）。取得の失敗は errors には入れない：errors があると status が error になり、
  // swing-flow の記事は VIX・イベント警戒も含めて作れなくなる（risk_self.py。SPEC 7-1）。
  // 代わりに、待っている日の値が取れないとき（SPEC 10-3）は generation.warnings に書き、取りに行ったその実行を赤くする
  let trial = prevTrial ? { ...prevTrial, note: TRIAL_NOTE } : prevTrial, trialFetched = false;
  if (trialRefresh) {
    const target = trialTarget(prevTrial, nowMs);
    trial = await fetchTrial({ nowMs, fetchImpl, sleep, attempts: trialAttemptsSoFar(prevTrial, target) + 1, attemptsFor: target, prevRatesVol: prevTrial && prevTrial.rates_vol, log });
    trialFetched = true;
    for (const w of trial.warnings) log(`::warning title=米国債の値動き（記事に使用）::${w}`);
  }
  const ratesAlert = trial ? ratesVolAlert(trial, nowMs) : null;
  // 赤くするのは、この実行で取りに行ったのに取れていないときだけ（取りに行かない起動は赤くしない。
  // 取り直しの上限〈3回〉に達した実行と、その後の手動の実行。値が無い・2営業日以上古いときは1回目から）
  const trialRed = trialFetched && ratesAlert !== null;
  if (trialRed) log(`::error title=米国債の値動き（記事に使用）::${ratesAlert.message}`);
  const warnings = [...(vix && vix.warnings ? vix.warnings : []), ...fetchNotes, ...event.warnings, ...(ratesAlert ? [ratesAlert.message] : [])];

  const doc = {
    schema: view.SCHEMA,
    as_of: toJstIso(nowMs),
    timezone: "Asia/Tokyo",
    vix,
    event,
    trial,
    generation: {
      status: errors.length ? "error" : warnings.length ? "warning" : "ok",
      errors,
      warnings,
      run_url: env.GITHUB_SERVER_URL && env.GITHUB_REPOSITORY && env.GITHUB_RUN_ID
        ? `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}` : null,
    },
    citations: cfg.CITATIONS,
    notes: [
      `VIX の順位（rank_pct）は、当日を含む直近${cfg.VIX.window}営業日の終値のうち、当日の終値以下だった日の割合（%）。自前の定義（risk/SPEC.md 3節）。`,
      "VIX の date は米国の営業日（VIX の終値の日）。日本時間では翌朝にあたる。",
      `イベント警戒は、日本時間のその日の${cfg.EVENT.baseJstHour}:00から${cfg.EVENT.windowDays}日以内に発表される最重要の予定（risk/events.csv）が${cfg.EVENT.highCount}件以上で High、それ未満で Normal。自前の定義（risk/SPEC.md 5節）。`,
      `VIX の threshold_pct（${cfg.VIX.thresholdPct}）は swing-flow の SPEC 3-6 の基準を写したもの。記事の取引可否の判定は swing-flow 側で行う。`,
      `trial.rates_vol は米国債の値動き（MOVE の代わり）：米財務省の2・5・10・30年の金利の1日の変化（bp）を直近${cfg.TRIAL.ratesVol.lookback}営業日ならべた二乗平均平方根を4つの年限で平均し、直近${cfg.TRIAL.ratesVol.window}個での順位（rank_pct）を出す。自前の定義（risk/SPEC.md 10-1）。threshold_pct（${cfg.TRIAL.ratesVol.thresholdPct}）は swing-flow の MOVE の基準。swing-flow の記事が使う（risk/SPEC.md 7-1）。`,
    ],
  };

  if (prev && stable(prev) === stable(doc)) {
    log(`内容に変化がないため、risk.json は書き換えません（VIX ${vix ? vix.date : "なし"}・イベント警戒 ${event.level}）`);
    return errors.length || trialRed ? 1 : 0;
  }
  fs.mkdirSync(dataDir, { recursive: true });
  const tmp = `${riskPath}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(doc, null, 2) + "\n");
  fs.renameSync(tmp, riskPath);
  log(`保存完了: ${riskPath}（VIX ${vix ? `${vix.date} 順位 ${vix.rank_pct}%` : "なし"}、イベント警戒 ${event.level}（${event.count ?? "-"}件）、status=${doc.generation.status}）`);
  for (const w of warnings) log(`::warning title=取引可否の指標の確認::${w}`);
  return errors.length || trialRed ? 1 : 0;
}

module.exports = { run, stable, computeEvent, trialNeedsRefresh, trialTarget, trialAttemptsSoFar, ratesVolRowsNeeded, ratesVolAlert, previousBondDay };

if (require.main === module) {
  const argv = process.argv.slice(2);
  const i = argv.indexOf("--data-dir");
  if (i >= 0 && !argv[i + 1]) { console.error("--data-dir の後に場所を書いてください"); process.exit(2); }
  const dataDir = i >= 0 ? path.resolve(argv[i + 1]) : DATA_DIR;
  run({ argv, dataDir }).then((code) => { process.exitCode = code; }).catch((e) => { console.error(e); process.exitCode = 1; });
}
