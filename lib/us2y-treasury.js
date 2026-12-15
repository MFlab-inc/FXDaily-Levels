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

// 米国の値の年は米東部の年（日本時間の年が先に変わっても、新しい年の行は米東部の年が変わるまで出ない。rates/run-daily.js と同じ）
function etYear(now = new Date()) {
  return Number(new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric" }).format(now));
}

// 年ごとのCSV → [{ date: "YYYY-MM-DD", value: number|null }]（古い順）。value が null＝その日の2年が空欄（N/A）。
// 行が無い年（年初。財務省は本文が空のHTTP 200で返す）は空の配列。形式が想定と違うときは、黙って捨てずに例外にする
function parseCsv(text) {
  const lines = String(text).replace(/^\uFEFF/, "").split(/\r?\n/).filter((l) => l.trim() !== "");
  if (!lines.length) return [];
  const header = lines[0].split(",").map((h) => h.trim().replace(/^"|"$/g, ""));
  const iDate = header.indexOf("Date"), i2 = header.indexOf("2 Yr");
  if (iDate < 0 || i2 < 0) throw new Error("財務省CSV: 列名に Date または 2 Yr がありません（形式が変わった可能性）");
  const byDate = new Map();
  for (const line of lines.slice(1)) {
    const c = line.split(",").map((x) => x.trim().replace(/^"|"$/g, ""));
    const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(c[iDate] || "");
    if (!m) throw new Error(`財務省CSV: 日付の形式が想定外です: ${JSON.stringify(c[iDate])}`);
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

async function fetchTreasuryUS2Y({ getText, now = new Date() }) {
  const year = etYear(now);
  const january = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", month: "numeric" }).format(now) === "1";
  let rows = await readYear(getText, year, { january });
  let pair = lastTwo(rows);
  if (!pair) { // 年初：その年の値が0〜1本。前の年の終わりと合わせる
    const prevRows = await readYear(getText, year - 1, { january: false });
    rows = [...prevRows, ...rows];
    pair = lastTwo(rows);
  }
  if (!pair) throw new Error("財務省CSV 2 Yr データ不足");
  const [p, c] = pair;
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

module.exports = { fetchTreasuryUS2Y, parseCsv, csvUrl, etYear, lastTwo, SOURCE };
