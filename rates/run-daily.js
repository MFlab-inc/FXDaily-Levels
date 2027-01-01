"use strict";

/**
 * 日米2年金利フィード（data/rates.json）の更新。仕様は rates/SPEC.md。
 *
 *   node rates/run-daily.js              取得して data/rates.json を更新する（手動実行・常に取得）
 *   node rates/run-daily.js --if-stale   公表前、または既に最新で健全なら、取得せずに終了（rates.yml の schedule・workflow_run・外部cron用）
 *   node rates/run-daily.js --check-fresh  外部へ接続せず、rates.json が「いま」最新か確かめる（健全なら0、古ければ1）
 *
 * 米国：米財務省 Daily Treasury Par Yield Curve Rates の年ごとのCSV（一次）。同じ財務省のXMLと照合し、CSVが取れないときは
 *       XMLの値を使う（2026-12-02）。FREDは使わない。
 * 日本：財務省 国債金利情報（jgbcm.csv ＋ 必要なときだけ jgbcm_all.csv）。
 * 既存の fetch.js・intraday.js・daily-levels.json には触れない。
 */
const fs = require("fs");
const path = require("path");
const cfg = require("./config");
const parse = require("./lib/parse");
const cal = require("./lib/calendar");
const { httpGet } = require("./lib/http");
const { buildSnapshot } = require("./lib/snapshot");
const view = require("./lib/view");
const { toJstIso, nyWallMs, isoDate } = require("../mtf/lib/ny-time");

const DATA_DIR = path.join(__dirname, "..", "data");
const HOLIDAYS_PATH = path.join(__dirname, "jp-holidays.csv");

const mergeRows = (...lists) => {
  const m = new Map();
  for (const rows of lists) for (const r of rows) m.set(r.date, r);
  return [...m.values()].sort((a, b) => (a.date < b.date ? -1 : 1));
};

function loadBundledHolidays() {
  return parse.parseCaoHolidays(parse.decodeShiftJis(fs.readFileSync(HOLIDAYS_PATH)));
}

// 同梱の祝日表（rates/jp-holidays.csv）が、今年と来年をカバーしていなければ、更新を促す警告（GitHub Actions の注釈）
function holidayCoverageWarning(holidays, today) {
  const need = Number(today.slice(0, 4)) + 1;
  const years = new Set([...holidays].map((d) => Number(d.slice(0, 4))));
  return years.has(need) ? null
    : `::warning title=祝日表の更新が必要::rates/jp-holidays.csv に${need}年がありません。内閣府の祝日CSVで更新してください（${need + 1}年に入ると日本の営業日を決められず、判定できません になります）`;
}

function readJson(p) {
  if (!fs.existsSync(p)) return null;
  try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return null; }
}

// ---- 取得 ----
// 米2年：財務省の年ごとのCSV（一次）。取れない・読めないときは、同じ財務省の年ごとのXMLを値に使う。
// CSVとXMLのどちらも取れないときは失敗（rates.json の米2年は前回の値に stale を付けて残し、判定できません）。
// 年初（米東部の1月）は、その年のファイルがまだ無いことがある：旧取得先は本文が空のHTTP 200、新しい取得先は
// HTTP 404 になりうる。どちらも「その年の行はまだ無い」として扱い、前の年のファイルで続ける（1月以外の404は失敗）。
async function fetchUs({ nowMs, get, log }) {
  const fetchedAt = toJstIso(nowMs);
  // 米国の値の年は米東部の年（日本時間の年が先に変わっても、新しい年の行は米東部の年が変わるまで出ない）
  const etDate = isoDate(nyWallMs(nowMs));
  const year = Number(etDate.slice(0, 4));
  const january = etDate.slice(5, 7) === "01";
  const KIND = {
    csv: { url: cfg.URLS.treasuryCsv, parse: parse.parseTreasuryCsv, name: "CSV" },
    xml: { url: cfg.URLS.treasuryXml, parse: parse.parseTreasuryXml, name: "XML" },
  };
  const readYear = async (kind, y) => {
    const k = KIND[kind];
    try {
      return k.parse((await get(k.url(y), `treasury:${kind}:${y}`)).bytes.toString("utf8"), { allowEmpty: true });
    } catch (e) {
      if (january && y === year && e.status === 404) {
        log(`  米2年: 財務省の${y}年の${k.name}がまだありません（HTTP 404。年初のため、前の年で続けます）`);
        return [];
      }
      throw e;
    }
  };
  // 今年の行が少ない（年初）ときは、5営業日前まで届かないので、前の年も取る
  const readSeries = async (kind) => {
    let rows = await readYear(kind, year);
    if (rows.length < cfg.US_YEAR_MIN_ROWS) rows = mergeRows(await readYear(kind, year - 1), rows);
    if (!rows.length) throw new Error(`財務省${KIND[kind].name}: データ行がありません`);
    return rows;
  };

  let csvError;
  try {
    const rows = await readSeries("csv");
    // 同じ財務省のXMLで照合する（取れなくても、CSVの値の採用は止めない。照合は「未実施」と記録する）
    let xml;
    try {
      xml = { rows: await readSeries("xml") };
    } catch (e) { xml = { error: e.message }; log(`  XML照合は未実施: ${e.message}`); }
    return { rows, xml, fetchedAt, source: "csv" };
  } catch (e) {
    csvError = e.message;
    log(`  米2年: 財務省のCSVを取得・解析できないため、同じ財務省のXMLの値を使います（${csvError}）`);
  }
  try {
    const rows = await readSeries("xml");
    // 値はXMLから取ったので、CSVとの照合はできない。取得の失敗（generation.errors）には入れず、
    // rates.json の us2y.source・csv_error と、GitHub Actions の注釈で知らせる（判定は止めない）
    log(`::warning title=米財務省CSV::財務省のCSVを取得できず、XMLの値を使いました（${csvError}）`);
    return {
      rows, fetchedAt, source: "xml", csvError,
      xml: { error: "CSVを取得できなかったため、XMLの値を使っている（照合なし）" },
    };
  } catch (e) {
    return { error: `米財務省のCSV・XMLの取得・解析に失敗: CSV=${csvError}／XML=${e.message}` };
  }
}

async function fetchJp({ nowMs, get, log }) {
  const fetchedAt = toJstIso(nowMs);
  try {
    const month = await get(cfg.URLS.mofMonth, "mof:jgbcm.csv");
    let rows = parse.parseMofCsv(parse.decodeShiftJis(month.bytes));
    // 月初は当月ファイルの行が少なく、5営業日前まで届かない。全期間ファイルで補う
    const need = rows.filter((r) => r.milli !== null).length < cfg.MOF_MONTH_MIN_ROWS;
    let partial = null;
    if (need) {
      log("  日2年: 当月ファイルの行が少ないため、全期間ファイルを取得します");
      try {
        const all = await get(cfg.URLS.mofAll, "mof:jgbcm_all.csv", { timeoutMs: cfg.HTTP.largeTimeoutMs });
        rows = mergeRows(parse.parseMofCsv(parse.decodeShiftJis(all.bytes)), rows);
      } catch (e) {
        // 当月ファイルだけで5営業日差まで足りるなら続行できる。足りなければ判定できません（snapshot.js が記録する）
        partial = `全期間ファイルを取得できませんでした: ${e.message}`;
        log(`  ${partial}`);
      }
    }
    return { rows, lastModified: month.lastModified, fetchedAt, partial };
  } catch (e) {
    return { error: `財務省の国債金利情報の取得・解析に失敗: ${e.message}` };
  }
}

// 内閣府の祝日CSV（最新の祝日表）。取れなければ、同梱の祝日表（rates/jp-holidays.csv）だけを使う
async function loadHolidays({ get, log }) {
  const bundled = loadBundledHolidays();
  try {
    const live = parse.parseCaoHolidays(parse.decodeShiftJis((await get(cfg.URLS.caoHolidays, "cao:holidays")).bytes));
    return { holidays: new Set([...bundled, ...live]), source: "cao_live+bundled" };
  } catch (e) {
    log(`  祝日表: 内閣府CSVを取得できないため、同梱の祝日表を使います（${e.message}）`);
    return { holidays: bundled, source: "bundled" };
  }
}

// 内容の比較用（取得の時刻などの毎回変わる項目を除く）。同じ内容なら書き込まず、コミットも作らない
function stable(doc) {
  const c = JSON.parse(JSON.stringify(doc));
  delete c.as_of;
  delete c.calendar_source;
  if (c.us2y) delete c.us2y.fetched_at;
  if (c.jp2y) delete c.jp2y.fetched_at;
  if (c.generation) delete c.generation.run_url;
  return JSON.stringify(c);
}

async function run({
  argv = process.argv.slice(2), nowMs = Date.now(), fetchImpl, sleep, dataDir = DATA_DIR,
  log = console.log, env = process.env, bundledOnly = false,
} = {}) {
  const ifStale = argv.includes("--if-stale"), checkFresh = argv.includes("--check-fresh");
  const ratesPath = path.join(dataDir, "rates.json");
  const prev = readJson(ratesPath);
  const get = (url, label, opts = {}) => httpGet(url, { label, fetchImpl, sleep, ...opts });

  // ---- 外部へ接続しない確認 ----
  if (checkFresh) {
    const warn = holidayCoverageWarning(loadBundledHolidays(), cal.jstParts(nowMs).date);
    if (warn) log(warn);
    const r = view.evaluate(prev, nowMs, loadBundledHolidays());
    log(`${r.state === "ok" ? "OK" : r.state === "pending" ? "PENDING" : "STALE"}: ${r.reasons.join("／") || "米・日とも最新"}`);
    return r.state === "stale" ? 1 : 0;
  }

  const { date: today, min } = cal.jstParts(nowMs);
  const bundled = loadBundledHolidays();
  if (ifStale) {
    // 日2年の公表（翌営業日の午前9時30分頃）の前は、取りに行かない（財務省の年末年始の休み〔12/29〜1/3〕は公表が無いので対象外）
    try {
      if (cal.isMofPublishDay(today, bundled) && min < cfg.JP_READY_JST_MIN) {
        log("公表前（日本の営業日の9:40より前）のためスキップ。外部へは接続していません");
        return 0;
      }
    } catch (e) { if (!(e instanceof cal.CalendarError)) throw e; }
    const r = view.evaluate(prev, nowMs, bundled);
    if (r.state === "ok") { log("既に最新のためスキップ。外部へは接続していません"); return 0; }
    log(`取得が必要（${r.reasons.join("／")}）`);
  }

  const { holidays, source: calendarSource } = bundledOnly
    ? { holidays: bundled, source: "bundled" } : await loadHolidays({ get, log });
  const [us, jp] = await Promise.all([
    fetchUs({ nowMs, get, log }),
    fetchJp({ nowMs, get, log }),
  ]);
  if (us.error) log(`NG: ${us.error}`);
  if (jp.error) log(`NG: ${jp.error}`);
  if (us.error && jp.error) {
    log("米・日ともに取得できなかったため、rates.json は更新しません（前回の内容のまま。古ければ --check-fresh が赤くします）");
    return 1;
  }

  const snap = buildSnapshot({ nowMs, holidays, prev, us, jp });
  let pendingWindow = false;
  try { pendingWindow = cal.isMofPublishDay(today, holidays) && min < cfg.PENDING_UNTIL_JST_MIN; } catch (e) { if (!(e instanceof cal.CalendarError)) throw e; }
  const status = snap.errors.length ? "partial" : snap.notFresh ? (pendingWindow ? "pending" : "partial") : "ok";
  const jstHour = Math.floor(min / 60);
  const retryExpected = status !== "ok" && jstHour < cfg.SAME_DAY_RETRY_UNTIL_JST_HOUR;
  const doc = {
    schema: view.SCHEMA,
    as_of: toJstIso(nowMs),
    timezone: "Asia/Tokyo",
    us2y: snap.us2y, jp2y: snap.jp2y, spread: snap.spread, change_5d: snap.change_5d,
    judgment: snap.judgment,
    generation: {
      status, complete: status === "ok", errors: snap.errors,
      retry_expected: retryExpected,
      // rates.yml は schedule（JST 13:45 まで）のほかに、intraday.yml・daily.yml の完了のたび（workflow_run）にも
      // 起動するため、14時以降も再取得は続きうる。「自動の再試行が無い」とは言い切らない（SPEC 5-2・8-2）。
      retry_note: status === "ok"
        ? "取得・照合の問題はなく、米・日とも最新。再試行は不要"
        : retryExpected
          ? `同日中に rates.yml の再試行が残っている（schedule は JST ${cfg.SAME_DAY_RETRY_UNTIL_JST_HOUR}時頃まで。intraday.yml・daily.yml の完了のたびの起動もある）。次の実行で自動的に再取得される`
          : `rates.yml の schedule による同日中の再試行は終わっている（JST ${cfg.SAME_DAY_RETRY_UNTIL_JST_HOUR}時以降）。intraday.yml・daily.yml の完了のたびの再取得（workflow_run）は続きうるが、時刻は保証されない。復旧は次の自動の再取得、翌営業日の定期実行、または rates.yml の手動実行(workflow_dispatch)`,
      run_url: env.GITHUB_SERVER_URL && env.GITHUB_REPOSITORY && env.GITHUB_RUN_ID
        ? `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}` : null,
    },
    calendar_source: calendarSource,
    citations: cfg.CITATIONS,
    notes: [
      "観測の時刻が違う：日本は東京、米国は米東部（約13時間のずれ）。同じ暦日どうしを並べている。",
      "判定は金利差の5営業日差の機械的な分類で、トレード判定ではない。",
    ],
  };

  if (prev && stable(prev) === stable(doc)) {
    log("内容に変化がないため、rates.json は書き換えません");
    return 0;
  }
  fs.mkdirSync(dataDir, { recursive: true });
  const tmp = `${ratesPath}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(doc, null, 2) + "\n");
  fs.renameSync(tmp, ratesPath);
  log(`保存完了: ${ratesPath}（status=${status}、判定=${doc.judgment.label}）`);
  return 0;
}

module.exports = { run, stable, loadBundledHolidays, holidayCoverageWarning };

if (require.main === module) {
  run().then((code) => { process.exitCode = code; }).catch((e) => { console.error(e); process.exitCode = 1; });
}
