"use strict";

/**
 * 米2年債利回りの第2候補：米財務省 Daily Treasury Par Yield Curve Rates の `2 Yr`（1営業日遅れ）。
 * fetch.js と intraday.js が、Yahoo 2YY=F を取れなかったときに使う（以前は FRED DGS2 だった）。
 *
 * FRED から財務省に替えた理由:
 *   - 2026-12-14 14:23 JST から、FRED（fredgraph.csv）が GitHub Actions から毎回タイムアウトし、
 *     ダッシュボードの US2Y が『取得失敗』になっていた（Yahoo 2YY=F はそれ以前から取れていなかった）。
 *   - rates/・risk/・realyield/ は『FRED は使わない』（FRED の規約に自動取得の禁止の文がある）と決めている。
 *     財務省のCSVは rates/ が毎日取れていて、値は FRED DGS2 と同じ（rates/SPEC.md 2節）。
 *
 * 読み取り（列・形式）は rates/lib/parse.js の parseTreasuryCsv と同じ規則（形式が変わったら例外になる）。
 * 取得（HTTP）は呼び出し側の getText(url, label) → 本文の文字列。再試行・タイムアウトは呼び出し側の fetchWithRetry に任せる。
 */
// intraday.js は一時フォルダに複製して試験する（lib/test/helpers.js）ので、rates/ に依存せず、このファイルだけで動かす。
// 形式（列名 Date・2 Yr、日付 MM/DD/YYYY、新しい順）の読み取りは rates/lib/parse.js と同じ。同じ結果になることは試験で確かめる。
const TREASURY_ARCHIVE_BASE =
  "https://home.treasury.gov/resource-center/data-chart-center/interest-rates/daily-treasury-rate-archives";
const csvUrl = (year) => `${TREASURY_ARCHIVE_BASE}/par-yield-curve-rates-${year}.csv`;

const SOURCE = "treasury:2Yr(前営業日値)";

// 米東部の年・月・日。米国の値の年は米東部の年（日本時間の年が先に変わっても、新しい年の行は米東部の年が変わるまで出ない。rates/run-daily.js と同じ）
function etParts(now = new Date()) {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", year: "numeric", month: "numeric", day: "numeric" }).formatToParts(now);
  const n = (t) => Number(parts.find((p) => p.type === t).value);
  const [year, month, day] = [n("year"), n("month"), n("day")];
  return { year, month, day, iso: `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}` };
}
const etYear = (now = new Date()) => etParts(now).year;

// 採用する最新行が、米東部の今日からこの日数より古ければ失敗にする（空・欠けた応答の年に、前の年の値を『最新』として出さないため。
// 米国の連休は最長でも4日ほど。財務省が数日遅れても止めない余裕を見て10日）
const MAX_AGE_DAYS = 10;
const daysBetween = (isoA, isoB) => Math.round((Date.parse(`${isoB}T00:00:00Z`) - Date.parse(`${isoA}T00:00:00Z`)) / 86400000);

// 年ごとのCSV → [{ date: "YYYY-MM-DD", value: number|null }]（古い順）。value が null＝その日の2年が空欄（N/A）。
// 行が無い年（年初。財務省は本文が空のHTTP 200で返す）は空の配列。形式が想定と違うときは、黙って捨てずに例外にする
function parseCsv(text) {
  const lines = String(text).replace(/^\uFEFF/, "").split(/\r?\n/).filter((l) => l.trim() !== "");
  if (!lines.length) return [];
  const unq = (x) => x.trim().replace(/^"|"$/g, "").trim();
  const header = lines[0].split(",").map(unq);
  const iDate = header.indexOf("Date"), i2 = header.indexOf("2 Yr");
  if (iDate < 0 || i2 < 0) throw new Error("財務省CSV: 列名に Date または 2 Yr がありません（形式が変わった可能性）");
  const byDate = new Map();
  for (const line of lines.slice(1)) {
    const c = line.split(",").map(unq);
    const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(c[iDate] || "");
    const real = m && new Date(Date.UTC(+m[3], +m[1] - 1, +m[2])).toISOString().slice(0, 10) === `${m[3]}-${m[1]}-${m[2]}`;
    if (!real) throw new Error(`財務省CSV: 日付の形式が想定外です: ${JSON.stringify(c[iDate])}`);
    const raw = (c[i2] || "").trim();
    let value = null;
    if (raw !== "" && raw !== "N/A") {
      if (!/^\d+(\.\d{1,3})?$/.test(raw)) throw new Error(`財務省CSV: 2 Yr の値が読めません（${m[0]}）: ${JSON.stringify(raw)}`);
      value = Number(raw);
    }
    byDate.set(`${m[3]}-${m[1]}-${m[2]}`, value);
  }
  return [...byDate.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([date, value]) => ({ date, value }));
}

// 値のある最後の2行（古い順の rows から）。足りなければ null
function lastTwo(rows) {
  const v = rows.filter((r) => r.value !== null);
  return v.length >= 2 ? [v[v.length - 2], v[v.length - 1]] : null;
}

async function readYear(getText, year, { january }) {
  try {
    return parseCsv(await getText(csvUrl(year), `treasury:${year}`));
  } catch (e) {
    // 年初は、その年のファイルがまだ無い（HTTP 404）ことがある。前の年で続ける（1月以外の404は失敗）
    if (january && /HTTP 404/.test(String(e.message))) return [];
    throw e;
  }
}

async function fetchOnce({ getText, now }) {
  const { year, month, iso: today } = etParts(now);
  const january = month === 1;
  let rows = await readYear(getText, year, { january });
  let pair = lastTwo(rows);
  // 年初（米東部の1月）だけ、その年の値が0〜1本のとき、前の年の終わりと合わせる。1月以外で今年が空・欠けているのは異常なので、前の年の値で埋めず失敗にする
  if (!pair && january) {
    const prevRows = await readYear(getText, year - 1, { january: false });
    rows = [...prevRows, ...rows];
    pair = lastTwo(rows);
  }
  if (!pair) throw new Error("財務省CSV 2 Yr データ不足");
  const [p, c] = pair;
  const age = daysBetween(c.date, today);
  if (age > MAX_AGE_DAYS) throw new Error(`財務省CSV 2 Yr の最新（${c.date}）が古すぎます（米東部の今日 ${today} まで ${age} 日。上限 ${MAX_AGE_DAYS} 日）`);
  const value = c.value, prev = p.value;
  if (!(value > 0.05 && value < 20 && prev > 0.05 && prev < 20)) throw new Error(`財務省CSV 2 Yr が妥当範囲外: ${prev} → ${value}`); // 範囲チェック（Yahoo 側と同じ）
  return {
    label: "米2年債利回り",
    value: Number(value.toFixed(3)),
    prev: Number(prev.toFixed(3)),
    change: Number((value - prev).toFixed(3)),
    changePct: Number((((value - prev) / prev) * 100).toFixed(2)),
    source: SOURCE,
  };
}

// 失敗の文言の頭に『財務省』を付ける（Yahoo の失敗は握りつぶすので、ダッシュボードの『US2Y: …』がどの取得先の失敗か分かるように）
async function fetchTreasuryUS2Y({ getText, now = new Date() }) {
  try {
    return await fetchOnce({ getText, now });
  } catch (e) {
    e.message = `財務省: ${e.message}`;
    throw e;
  }
}

module.exports = { fetchTreasuryUS2Y, parseCsv, csvUrl, etYear, etParts, lastTwo, MAX_AGE_DAYS, SOURCE };
