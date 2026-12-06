"use strict";

/**
 * 米国の10年の実質金利（data/real-yield.json）の更新。仕様は realyield/SPEC.md。
 *
 *   node realyield/run-daily.js              取得して data/real-yield.json を更新する（手動実行・常に取得）
 *   node realyield/run-daily.js --if-stale   待っている米国の日付の値があれば、取得せずに終了（real-yield.yml の schedule・workflow_run 用）。
 *                                            無ければ取りに行く（前回から60分あけ、待っている米国の日付ごとに3回まで。SPEC 4節）
 *   --data-dir <dir>                         real-yield.json を置く場所（既定は data/。PR の試験で実データを取得して見るときに使う）
 *
 * 取得先は米財務省 Daily Treasury Par Real Yield Curve Rates の年ごとのCSVだけ。FRED・ALFRED は使わない（SPEC 2節）。
 * 書くのは data/real-yield.json だけ。rates/・risk/ のファイル（rates.json・risk.json）には触れない（部品を読み込むだけ）。
 * 取引可否の判定には使わない（swing-flow の記事の「外れるサイン」の確認などの、表示の材料。SPEC 1節）。
 */
const fs = require("fs");
const path = require("path");
const cfg = require("./config");
const { parseRealYieldCsv } = require("./lib/parse");
const ratesCfg = require("../rates/config");
const ratesCal = require("../rates/lib/calendar");
const { httpGet } = require("../rates/lib/http");
const { toJstIso, nyWallMs, isoDate } = require("../mtf/lib/ny-time");

const SCHEMA = "fxdaily-levels/real-yield/v1";
const DATA_DIR = path.join(__dirname, "..", "data");
const FILE = "real-yield.json";
const PREFIX = "10年の実質金利：";

function readJson(p) {
  if (!fs.existsSync(p)) return null;
  try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return null; }
}

// 内容の比較用（作った時刻・run_url を除く）。同じ内容なら書き込まず、コミットも作らない
function stable(doc) {
  const c = JSON.parse(JSON.stringify(doc));
  delete c.as_of;
  if (c.generation) delete c.generation.run_url;
  return JSON.stringify(c);
}

const jstDate = (ms) => toJstIso(ms).slice(0, 10);

// 回数を数える区切り：待っている米国の日付（"us:YYYY-MM-DD"。米東部18:30を過ぎた、米国債市場の最新の営業日。
// rates/ の米2年・risk/ の米国債の値動きと同じ暦）。決められないとき（ふつうは起きない）は日本時間の日付（"jst:YYYY-MM-DD"）
function targetOf(prev, nowMs) {
  const r = prev && prev.real_10y;
  const known = new Set((r && Array.isArray(r.history) ? r.history : []).map((h) => h.date));
  try {
    return `us:${ratesCal.expectedUsLatest(nowMs, known, {
      readyMin: ratesCfg.US_READY_ET_MIN, uncertainClosedAfterHours: ratesCfg.UNCERTAIN_US_CLOSED_AFTER_HOURS,
    })}`;
  } catch {
    return `jst:${jstDate(nowMs)}`;
  }
}

// 同じ区切り（target）の中で、すでに何回取りに行ったか。回数が壊れていれば1回とみなす
function attemptsSoFar(prev, target) {
  if (!prev || prev.attempts_for !== target) return 0;
  return Number.isInteger(prev.attempts) && prev.attempts > 0 ? prev.attempts : 1;
}

// --if-stale で取りに行くか（SPEC 4節）。{ fetch: boolean, reason }
//   前回の記録が無い → 取る
//   待っている米国の日付の値があり、前回の取得も成功 → 取らない
//   前回から60分たっていない → 取らない
//   待っている米国の日付で3回取った → 取らない。ただし前回の取得から12時間たつごとに1回だけ取り直す
//   それ以外（値がまだ無い・前回の取得に失敗した）→ 取る
function needsFetch(prev, nowMs) {
  if (!prev || prev.schema !== SCHEMA || !prev.fetched_at) return { fetch: true, reason: "前回の記録がありません" };
  const fetchedMs = Date.parse(prev.fetched_at);
  if (!Number.isFinite(fetchedMs)) return { fetch: true, reason: "前回の取得の時刻が読めません" };
  const target = targetOf(prev, nowMs);
  const r = prev.real_10y;
  const failed = !r || r.error || r.last_error || typeof r.date !== "string";
  if (!failed) {
    if (target.startsWith("us:") && r.date >= target.slice(3)) return { fetch: false, reason: `既に最新（米国 ${r.date} まで）` };
    if (target.startsWith("jst:") && prev.attempts_for === target) return { fetch: false, reason: `日本時間 ${target.slice(4)} の分は取得済み` };
  }
  const n = attemptsSoFar(prev, target);
  const since = nowMs - fetchedMs;
  if (since < cfg.MIN_REFETCH_MINUTES * 60000) return { fetch: false, reason: `前回の取得から${cfg.MIN_REFETCH_MINUTES}分たっていないため` };
  const capped = n >= cfg.MAX_FETCHES_PER_TARGET;
  if (capped && since < cfg.RETRY_AFTER_CAP_HOURS * 3600000) {
    return { fetch: false, reason: `待っている ${target} のために${n}回取りに行ったため（上限。前回の取得から${cfg.RETRY_AFTER_CAP_HOURS}時間たてば1回だけ取り直す）` };
  }
  const why = failed ? "前回の取得に失敗"
    : target.startsWith("us:") ? `米国 ${target.slice(3)} の値がまだありません（最新 ${r.date}）`
      : `日本時間 ${target.slice(4)} の分をまだ取っていません`;
  return { fetch: true, reason: capped ? `${why}。上限の後、前回の取得から${cfg.RETRY_AFTER_CAP_HOURS}時間たったので1回だけ取り直す` : why };
}

function mergeByDate(...lists) {
  const m = new Map();
  for (const rows of lists) for (const r of rows) m.set(r.date, r);
  return [...m.values()].sort((a, b) => (a.date < b.date ? -1 : 1));
}

// 取得して、最新の値と直近 HISTORY_N 日の履歴を作る。使えないときは例外。
// 返り値：{ real, warnings }（warnings は止めない種類の知らせ。前の年のファイルを取れず履歴が短い、など）
async function fetchReal({ nowMs, fetchImpl, sleep, prevGood, log }) {
  const warnings = [];
  const nyDate = isoDate(nyWallMs(nowMs));
  const year = Number(nyDate.slice(0, 4));
  // 年初：米東部の1月で、今年の行をまだ一度も得ていない間だけ、今年のファイルの404・行の無い本文を「行はまだ無い」として
  // 前の年で続ける（risk/ の米国債の値動きと同じ考え方。それ以外の404・空は失敗）
  const yearNotStarted = nyDate.slice(5, 7) === "01" && !(prevGood && prevGood.date >= `${year}-01-01`);
  const readYear = async (y) => {
    const lenient = yearNotStarted && y === year;
    try {
      const r = await httpGet(cfg.csvUrl(y), { label: `treasury:real:${y}`, fetchImpl, sleep, ...cfg.HTTP });
      lastModified.set(y, r.lastModified || null);
      return parseRealYieldCsv(r.bytes.toString("utf8"), { allowEmpty: lenient });
    } catch (e) {
      if (lenient && e.status === 404) return [];
      throw e;
    }
  };
  const lastModified = new Map(); // 年 → ファイルの Last-Modified（公表の時刻を後で確かめるため）
  let rows = await readYear(year);
  if (yearNotStarted && !rows.length) log(`  10年の実質金利: 財務省の${year}年のファイルはまだありません（年初のため、前の年から作ります）`);
  // 今年の値が履歴の日数に足りない（1〜3月ごろ）ときは、前の年も取る。
  // 前の年が取れなくても、今年の値があれば最新の値は出す（履歴が短くなる旨を知らせる）。今年の値が無ければ失敗
  const thisYearValued = rows.filter((x) => x.value !== null).length;
  if (thisYearValued < cfg.HISTORY_N) {
    try {
      rows = mergeByDate(await readYear(year - 1), rows);
    } catch (e) {
      if (!thisYearValued) throw e;
      warnings.push(`${PREFIX}前の年（${year - 1}年）のファイルを取得・解析できず、履歴は今年の${thisYearValued}日分だけです（${e.message}）`);
    }
  }
  const valued = rows.filter((x) => x.value !== null);
  if (!valued.length) throw new Error(`${cfg.COLUMN} の値がある行がありません`);
  const latest = valued[valued.length - 1];
  // 米東部の今日より先の日付は使わない（ファイルの誤り）
  if (latest.date > nyDate) throw new Error(`取得したファイルの最新日 ${latest.date} が、米東部の今日（${nyDate}）より先です（ファイルの誤りの可能性）`);
  // 前回の正しい値より古い日付に戻さない（ファイルの欠け・取得先の変更の可能性）。前回の値が米東部の今日より先（誤り）なら置き換える
  if (prevGood && prevGood.date <= nyDate && latest.date < prevGood.date) {
    throw new Error(`取得したファイルの最新日 ${latest.date} が、前回の値の日付 ${prevGood.date} より古い（ファイルの欠け・取得先の変更の可能性）`);
  }
  const latestYear = Number(latest.date.slice(0, 4));
  return {
    real: {
      date: latest.date, value: latest.value, unit: "%", column: cfg.COLUMN,
      source_url: cfg.csvUrl(latestYear),
      last_modified: lastModified.get(latestYear) ?? null,
      history: valued.slice(-cfg.HISTORY_N),
    },
    warnings,
  };
}

async function run({
  argv = process.argv.slice(2), nowMs = Date.now(), fetchImpl, sleep, dataDir = DATA_DIR,
  log = console.log, env = process.env,
} = {}) {
  const ifStale = argv.includes("--if-stale");
  const filePath = path.join(dataDir, FILE);
  const raw = readJson(filePath);
  const prev = raw && raw.schema === SCHEMA ? raw : null;

  if (ifStale) {
    const d = needsFetch(prev, nowMs);
    if (!d.fetch) { log(`${d.reason}のためスキップ。外部へは接続していません`); return 0; }
    log(`取得が必要（${d.reason}）`);
  }

  const target = targetOf(prev, nowMs);
  const attempts = attemptsSoFar(prev, target) + 1;
  const prevR = prev && prev.real_10y;
  const prevGood = prevR && !prevR.error && typeof prevR.date === "string" ? prevR : null;
  const warnings = [];
  let real, failed = false;
  try {
    const got = await fetchReal({ nowMs, fetchImpl, sleep, prevGood, log });
    real = got.real;
    warnings.push(...got.warnings);
  } catch (e) {
    failed = true;
    const msg = `${PREFIX}${e.message}`;
    warnings.push(msg);
    // 前回の正しい値があれば残して last_error を付ける（読む側は日付で使えるかを決める）。無ければ error だけ
    if (prevGood) {
      const { last_error, stale, ...keep } = prevGood;
      real = { ...keep, last_error: msg };
    } else {
      real = { error: msg };
    }
  }

  // 取得はできたが、待っている米国の日付の値が、上限の回数を取りに行っても無い（公表の遅れ・休場の見込み違いなど）
  if (!failed && target.startsWith("us:") && real.date < target.slice(3) && attempts >= cfg.MAX_FETCHES_PER_TARGET) {
    const e = target.slice(3);
    // 開くか前もって決まらない日（聖金曜・土曜の祝日の振替の金曜など）は、休場だった可能性がある
    const maybeClosed = ratesCal.usClosure(e) === "uncertain"
      ? "。この日は米国債市場が開くか前もって決まらない日のため、休場だった可能性があります（公表の時刻から24時間たつと、前の営業日を待つ扱いに戻ります）" : "";
    warnings.push(`${PREFIX}待っている米国 ${e} の値が、${attempts}回取りに行っても入っていません（最新は ${real.date}）${maybeClosed}`);
  }
  // 古さ（止めはしない）。取得先のファイルが更新されていないことに気づけるように
  if (!real.error) {
    const age = (Date.parse(`${jstDate(nowMs)}T00:00:00Z`) - Date.parse(`${real.date}T00:00:00Z`)) / 86400000;
    if (age > cfg.STALE_DAYS) {
      real.stale = true;
      warnings.push(`${PREFIX}最新の値が ${real.date} で、${cfg.STALE_DAYS}日より古くなっています（取得先のファイルが更新されていない可能性）`);
    }
  }

  const doc = {
    schema: SCHEMA,
    as_of: toJstIso(nowMs),
    timezone: "Asia/Tokyo",
    real_10y: real,
    fetched_at: toJstIso(nowMs),
    attempts_for: target,
    attempts,
    generation: {
      status: real.error ? "error" : warnings.length ? "warning" : "ok",
      warnings,
      run_url: env.GITHUB_SERVER_URL && env.GITHUB_REPOSITORY && env.GITHUB_RUN_ID
        ? `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}` : null,
    },
    citations: { us: cfg.CITATION },
    notes: [
      `real_10y は米財務省 Daily Treasury Par Real Yield Curve Rates の ${cfg.COLUMN}（物価連動国債〈TIPS〉の利回りから作る、物価の上昇分を除いた10年の利回り＝実質金利。単位 %）。` +
        "2026-11-27〜12-03 の5日で、ALFRED（セントルイス連銀のデータサイト）の DFII10（FRB の H.15 の10年の実質金利）と値が一致した（2026-12-07 に照合）。",
      "date は米国の日付（米東部）。その日の値は日本時間の翌朝に出る。history は値のある日の直近の並び（古い順）。" +
        "最新かどうかは、読む側が date と待っている米国の日付（attempts_for）・記事の日付の前の米国の営業日を比べて確かめる（realyield/SPEC.md 3-1）。",
      "取引可否の判定には使わない（swing-flow の記事の「外れるサイン」の確認などの、表示の材料。realyield/SPEC.md 1節）。",
    ],
  };

  for (const w of warnings) log(`::warning title=10年の実質金利::${w}`);
  // 赤くするのは、この実行で取りに行って取得・形式の確認に失敗したときだけ（公表待ちで値がまだ無いだけなら赤くしない）
  if (failed) log(`::error title=10年の実質金利::${warnings[0]}`);

  if (raw && stable(raw) === stable(doc)) {
    log("内容に変化がないため、real-yield.json は書き換えません");
    return failed ? 1 : 0;
  }
  fs.mkdirSync(dataDir, { recursive: true });
  const tmp = `${filePath}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(doc, null, 2) + "\n");
  fs.renameSync(tmp, filePath);
  log(`保存完了: ${filePath}（${real.error ? "値なし" : `${real.date} ${real.value}%${real.last_error ? "（前回の値。取得に失敗）" : ""}`}、` +
    `${target} のために${attempts}回目、status=${doc.generation.status}）`);
  return failed ? 1 : 0;
}

module.exports = { run, stable, needsFetch, targetOf, attemptsSoFar, SCHEMA };

if (require.main === module) {
  const argv = process.argv.slice(2);
  const i = argv.indexOf("--data-dir");
  if (i >= 0 && !argv[i + 1]) { console.error("--data-dir の後に場所を書いてください"); process.exit(2); }
  const dataDir = i >= 0 ? path.resolve(argv[i + 1]) : DATA_DIR;
  run({ argv, dataDir }).then((code) => { process.exitCode = code; }).catch((e) => { console.error(e); process.exitCode = 1; });
}
