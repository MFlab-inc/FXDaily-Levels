"use strict";

/**
 * 米財務省 Daily Treasury Par Real Yield Curve Rates（年ごとのCSV）の読み取り（SPEC 2節）。
 * 形式（2026-12-07 に確認）：1行目が `Date,"5 YR","7 YR","10 YR","20 YR","30 YR"`、日付は `MM/DD/YYYY`、
 * 値は小数2桁の %（例 `12/04/2026,2.73,2.81,2.90,3.13,3.26`）、新しい日付が先頭。
 * 想定と違う形（列名・日付・値・重複）は黙って捨てずに例外にする（形式の変更に気づけるように）。
 */
const cfg = require("../config");
const { parseMilli, splitCsvLine } = require("../../rates/lib/parse");

class ParseError extends Error {}

function isRealDate(y, m, d) {
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
}

// 返り値：古い順の [{ date: "YYYY-MM-DD", value: number|null }]（value は %。空欄・N/A は null）
// allowEmpty：行が無い年（年初で、その年の最初の行がまだ無い）を空の配列にする
function parseRealYieldCsv(text, { column = cfg.COLUMN, allowEmpty = false } = {}) {
  const lines = String(text).replace(/^﻿/, "").split(/\r?\n/).filter((l) => l.trim() !== "");
  if (!lines.length) { if (allowEmpty) return []; throw new ParseError("財務省CSV: 中身が空です"); }
  const header = splitCsvLine(lines[0]).map((h) => h.trim());
  const iDate = header.indexOf("Date"), iVal = header.indexOf(column);
  if (iDate < 0 || iVal < 0) {
    throw new ParseError(`財務省CSV: 列名に Date・${column} がありません（形式が変わった、または別のファイルの可能性）`);
  }
  const rows = new Map();
  lines.slice(1).forEach((line, k) => {
    const no = k + 2;
    const c = splitCsvLine(line);
    const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec((c[iDate] || "").trim());
    if (!m || !isRealDate(+m[3], +m[1], +m[2])) throw new ParseError(`財務省CSV: ${no}行目の日付の形式が想定外です`);
    const date = `${m[3]}-${m[1]}-${m[2]}`;
    if (rows.has(date)) throw new ParseError(`財務省CSV: ${no}行目: ${date} の行が重複しています`);
    const raw = (c[iVal] || "").trim();
    let value = null;
    if (raw !== "" && raw !== "N/A") {
      const milli = parseMilli(raw);
      if (milli === null) throw new ParseError(`財務省CSV: ${no}行目（${date}）の ${column} の値が読めません`);
      value = milli / 1000;
      if (!(value > cfg.VALUE_MIN_EXCLUSIVE && value < cfg.VALUE_MAX_EXCLUSIVE)) {
        throw new ParseError(`財務省CSV: ${no}行目（${date}）の ${column} が想定の範囲（${cfg.VALUE_MIN_EXCLUSIVE}%より大きく${cfg.VALUE_MAX_EXCLUSIVE}%未満）の外です`);
      }
    }
    rows.set(date, value);
  });
  if (!rows.size) { if (allowEmpty) return []; throw new ParseError("財務省CSV: データ行がありません"); }
  return [...rows.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([date, value]) => ({ date, value }));
}

module.exports = { ParseError, parseRealYieldCsv };
