"use strict";

/**
 * 米国の10年の実質金利（data/real-yield.json）の設定値。仕様は realyield/SPEC.md。
 * 取得先は米財務省 Daily Treasury Par Real Yield Curve Rates の年ごとのCSVだけ（FRED・ALFRED は使わない。SPEC 2節）。
 */

// 米財務省が 2026-12-01（米東部）の作り替えの後に置いている年ごとのファイル（名目の金利の rates/・risk/ と同じ置き場）
const ARCHIVE_BASE =
  "https://home.treasury.gov/resource-center/data-chart-center/interest-rates/daily-treasury-rate-archives";
const csvUrl = (year) => `${ARCHIVE_BASE}/par-real-yield-curve-rates-${year}.csv`;
const PAGE_URL = "https://home.treasury.gov/policy-issues/financing-the-government/interest-rate-statistics";

// 使う列（見出しは大文字の YR。名目の金利のファイルは "10 Yr" なので、取り違えると列名の確認で失敗する）
const COLUMN = "10 YR";
// real-yield.json に残す、値のある日の数（古い順）
const HISTORY_N = 60;
// 想定外の値の検出（%）。この範囲の外なら形式が変わったとみなして失敗にする
const VALUE_MIN_EXCLUSIVE = -10;
const VALUE_MAX_EXCLUSIVE = 10;

// 取りに行く回数（risk/ の米国債の値動きと同じ考え方。SPEC 4節）
const MIN_REFETCH_MINUTES = 60;   // 前回から60分はあける
const MAX_FETCHES_PER_TARGET = 3; // 待っている米国の日付ごとに3回まで
// 上限に達した後も値が無い・失敗が続くときは、前回の取得からこの時間がたつごとに1回だけ取り直す
// （土曜の朝に取り損ねても、月曜の朝までに取れるように。2026-12-07 の点検の指摘）
const RETRY_AFTER_CAP_HOURS = 12;
const STALE_DAYS = 7;             // 最新の値がこの日数（暦日）より古ければ警告

// 取得の待ち時間・再試行（rates/lib/http.js の httpGet に渡す）
const HTTP = { timeoutMs: 20000, retries: 1 };

const CITATION = `出典：米財務省 Daily Treasury Par Real Yield Curve Rates（${PAGE_URL}）の10年（10 YR）`;

module.exports = {
  ARCHIVE_BASE, csvUrl, PAGE_URL, COLUMN, HISTORY_N, VALUE_MIN_EXCLUSIVE, VALUE_MAX_EXCLUSIVE,
  MIN_REFETCH_MINUTES, MAX_FETCHES_PER_TARGET, RETRY_AFTER_CAP_HOURS, STALE_DAYS, HTTP, CITATION,
};
