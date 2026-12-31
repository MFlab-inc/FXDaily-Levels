"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const cal = require("../lib/calendar");
const cfg = require("../config");
const H = require("./helpers");
const { addDays } = require("../../mtf/lib/ny-time");

const lines = (name) => new Set(H.fixtureText(name).split("\n").filter(Boolean));
const US_DATES = lines("us-dates-2023-2026.txt");   // 財務省CSVにある日（2023-01-03〜2026-10-06、941日）
const JP_DATES = lines("jp-dates-2023-2026.txt");   // 財務省の国債金利情報で2年に値がある日（918日）
const holidays = H.holidays();
const days = (from, to) => { const out = []; for (let d = from; d <= to; d = addDays(d, 1)) out.push(d); return out; };

test("日本の営業日: 規則（土日・祝日・12/31・1/1〜1/3）が、2023-01〜2026-10 の財務省の全行と一致する", () => {
  assert.equal(JP_DATES.size, 918);
  const wrong = days("2023-01-01", "2026-10-06").filter((d) => cal.isJpBusinessDay(d, holidays) !== JP_DATES.has(d));
  assert.deepEqual(wrong, []);
});

test("米国の営業日: 休場と決めた日にデータは無く、開と決めた日にはデータがある。不確かな日は開閉どちらもありうる", () => {
  const uncertain = [];
  for (const d of days("2023-01-01", "2026-10-06")) {
    const c = cal.usClosure(d);
    if (c === "closed") assert.ok(!US_DATES.has(d), `休場のはずの ${d} にデータがある`);
    else if (c === "open") assert.ok(US_DATES.has(d), `開のはずの ${d} にデータが無い`);
    else uncertain.push([d, US_DATES.has(d)]);
  }
  // 規則だけでは決まらない日。実際の開閉（2023-04-07・2023-11-10・2026-04-03は開、2024-03-29・2025-04-18・2026-07-03は閉）
  assert.deepEqual(uncertain, [
    ["2023-04-07", true], ["2023-11-10", true], ["2024-03-29", false], ["2025-04-18", false],
    ["2026-04-03", true], ["2026-07-03", false],
  ]);
});

test("祝日表にその年が無いときは、日本の営業日を決められず例外（祝日表の更新が必要）", () => {
  assert.throws(() => cal.isJpBusinessDay("2028-01-04", holidays), cal.CalendarError);
  assert.throws(() => cal.isJpBusinessDay("2021-12-24", holidays), /2021年/);
});

const jstAt = H.jst;
const READY = cfg.JP_READY_JST_MIN;

test("日2年の最新のはずの日: 公表（翌営業日の9:40以降）を数える", () => {
  const e = (s) => cal.expectedJpLatest(jstAt(s), holidays, READY);
  assert.equal(e("2026-10-07 10:00"), "2026-10-06"); // 水曜の朝。10/6分が公表済み
  assert.equal(e("2026-10-07 09:39"), "2026-10-05"); // 公表前は、1つ前
  assert.equal(e("2026-10-05 10:00"), "2026-10-02"); // 月曜。金曜分
  assert.equal(e("2026-10-10 12:00"), "2026-10-08"); // 土曜。金曜の朝に木曜分が出たところまで
  assert.equal(e("2026-10-12 10:00"), "2026-10-08"); // 月曜の祝日（スポーツの日）。10/9分は10/13に公表
  assert.equal(e("2026-10-13 09:45"), "2026-10-09"); // 祝日明け
  assert.equal(e("2026-01-05 10:00"), "2025-12-30"); // 年始。12/31・1/1〜1/3 は営業日でない
});

test("公表のある日（推定：財務省は年末年始の休み 12/29〜1/3 に更新しない）: 営業日から 12/29・12/30 を除く。値の日付の営業日（債券市場）は変えない", () => {
  const pub = (d) => cal.isMofPublishDay(d, holidays);
  assert.deepEqual(["2026-12-28", "2027-01-04", "2026-12-25", "2025-12-26", "2026-01-05"].map(pub), [true, true, true, true, true]);
  assert.deepEqual(["2026-12-29", "2026-12-30", "2026-12-31", "2027-01-01", "2027-01-02", "2027-01-03"].map(pub), [false, false, false, false, false, false]);
  assert.equal(pub("2026-12-27"), false); // 日曜
  assert.equal(pub("2026-11-23"), false); // 祝日
  // 債券市場は 12/29・12/30 も開いていて、その日の値は財務省のCSVにある（2023・2024・2025年）
  for (const d of ["2023-12-29", "2024-12-30", "2025-12-29", "2025-12-30"]) {
    assert.equal(cal.isJpBusinessDay(d, holidays), true, d);
    assert.ok(JP_DATES.has(d), d);
    assert.equal(pub(d), false, d);
  }
  assert.equal(cal.prevMofPublishDay("2027-01-04", holidays), "2026-12-28");
  assert.equal(cal.prevMofPublishDay("2026-12-31", holidays), "2026-12-28");
});

test("日2年の最新のはずの日（上の推定を置いた規則の期待値。実際の 1/4 の公表は 2027-01-04 に確認）: 年末年始は 12/28 の公表分（12/25）のまま動かず、1/4 の 9:40 に12/30分まで進む（2026-12-29 10:35 から『古い』と赤くなった不具合）", () => {
  const e = (s) => cal.expectedJpLatest(jstAt(s), holidays, READY);
  assert.equal(e("2026-12-28 09:39"), "2026-12-24"); // 12/28 の公表前
  assert.equal(e("2026-12-28 09:40"), "2026-12-25"); // 12/28 の公表（12/25 分）
  for (const s of ["2026-12-29 00:00", "2026-12-29 10:00", "2026-12-30 14:00", "2026-12-31 23:59", "2027-01-01 10:00", "2027-01-02 12:00", "2027-01-03 23:59", "2027-01-04 09:39"]) {
    assert.equal(e(s), "2026-12-25", s); // 12/28 の公表のまま。12/28・12/29・12/30 分は 1/4 まで出ない
  }
  assert.equal(e("2027-01-04 09:40"), "2026-12-30"); // 1/4 の公表で 12/30 分まで
  assert.equal(e("2027-01-05 10:00"), "2027-01-04");
  // 他の年（12/29 が月曜の 2025 年）。12/26（金）の公表は 12/25 分。年明けの 1/5（月）9:40 に 12/30 分まで
  assert.equal(e("2025-12-26 10:00"), "2025-12-25");
  for (const s of ["2025-12-29 10:00", "2025-12-30 10:00", "2025-12-31 10:00", "2026-01-01 10:00", "2026-01-04 10:00", "2026-01-05 09:39"]) assert.equal(e(s), "2025-12-25", s);
  assert.equal(e("2026-01-05 09:40"), "2025-12-30");
  // 2027 年の年末（祝日表がある範囲）。12/28（火）の公表は 12/27 分で、12/29〜12/31 は動かない
  assert.equal(e("2027-12-28 10:00"), "2027-12-27");
  for (const s of ["2027-12-29 10:00", "2027-12-30 10:00", "2027-12-31 23:00"]) assert.equal(e(s), "2027-12-27", s);
});

const usAt = (s, present = []) => cal.expectedUsLatest(jstAt(s), new Set(present), {
  readyMin: cfg.US_READY_ET_MIN, uncertainClosedAfterHours: cfg.UNCERTAIN_US_CLOSED_AFTER_HOURS,
});

test("米2年の最新のはずの日: 米東部18:30以降なら現地の今日、前なら前日。休場は飛ばす", () => {
  assert.equal(usAt("2026-10-07 09:45"), "2026-10-06");  // 米東部 10/6 20:45
  assert.equal(usAt("2026-10-07 05:00"), "2026-10-05");  // 米東部 10/6 16:00。まだ10/6分は出ていない
  assert.equal(usAt("2026-10-12 09:45"), "2026-10-09");  // 米東部 日曜の夜 → 金曜
  assert.equal(usAt("2026-10-13 09:45"), "2026-10-09");  // 米東部 月曜(コロンブス・デー)の夜 → 金曜
  assert.equal(usAt("2026-11-27 09:45"), "2026-11-25");  // 感謝祭(11/26)の翌朝(日本) → 11/25
});

test("不確かな日（聖金曜）: 行が無いまま24時間が過ぎたら休場、行があれば開、直後は待つ", () => {
  // 2024-03-29（聖金曜。実際は閉）
  assert.equal(usAt("2024-03-30 09:00"), "2024-03-29");                // 米東部 金曜 20:00。まだ待つ
  assert.equal(usAt("2024-04-01 09:45"), "2024-03-28");                // 日曜の夜。行が無いまま約50時間 → 休場
  assert.equal(usAt("2024-04-01 09:45", ["2024-03-29"]), "2024-03-29"); // 行があれば開いていた
});

test("不確かな日：checkedAtMs（行の有無を確かめた時刻）を渡すと、24時間をその時刻から数える（表示時点の見直し用。2026-12-02）", () => {
  const opts = (checkedAt) => ({ readyMin: cfg.US_READY_ET_MIN, uncertainClosedAfterHours: cfg.UNCERTAIN_US_CLOSED_AFTER_HOURS, ...(checkedAt ? { checkedAtMs: jstAt(checkedAt) } : {}) });
  // 2024-03-29（聖金曜）。月曜の朝に、金曜 9:50 に確かめた行（木曜まで）だけで見直す
  assert.equal(cal.expectedUsLatest(jstAt("2024-04-01 09:45"), new Set(["2024-03-28"]), opts()), "2024-03-28");               // 今から数える：休場
  assert.equal(cal.expectedUsLatest(jstAt("2024-04-01 09:45"), new Set(["2024-03-28"]), opts("2024-03-29 09:50")), "2024-03-29"); // 確かめた時刻からはまだ：待つ
  assert.equal(cal.expectedUsLatest(jstAt("2024-04-01 09:45"), new Set(["2024-03-28"]), opts("2024-03-31 08:30")), "2024-03-28"); // 確かめた時刻に24時間すぎ：休場
});

test("履歴の穴: 開いているはずの日に行が無ければ検出する（休場・不確かな日は穴にしない）", () => {
  const us = H.usRows().map((r) => r.date);
  assert.deepEqual(cal.missingBusinessDays(us, (d) => cal.usClosure(d) === "open"), []);
  const jp = [...JP_DATES].filter((d) => d >= "2026-07-01").sort();
  assert.deepEqual(cal.missingBusinessDays(jp, (d) => cal.isJpBusinessDay(d, holidays)), []);
  const hole = jp.filter((d) => d !== "2026-09-30");
  assert.deepEqual(cal.missingBusinessDays(hole, (d) => cal.isJpBusinessDay(d, holidays)), ["2026-09-30"]);
});

test("復活祭の計算", () => {
  assert.equal(cal.easterSunday(2024), "2024-03-31");
  assert.equal(cal.easterSunday(2025), "2025-04-20");
  assert.equal(cal.easterSunday(2026), "2026-04-05");
});

test("境界：日2年は 9:40 ちょうどから公表済みとみなす（9:39 は前。9:40 は今日）", () => {
  const e = (t) => cal.expectedJpLatest(jstAt(t), holidays, READY);
  assert.equal(e("2026-10-07 09:39"), "2026-10-05");
  assert.equal(e("2026-10-07 09:40"), "2026-10-06");
});

test("境界：米2年は米東部 18:30 ちょうどから現地の今日を数える（18:29 は前日。サマータイムは JST 07:30）", () => {
  assert.equal(usAt("2026-10-07 07:29"), "2026-10-05");  // 米東部（夏時間）10/6 18:29
  assert.equal(usAt("2026-10-07 07:30"), "2026-10-06");  // 18:30
  assert.equal(usAt("2026-12-08 08:29"), "2026-12-04");  // 米東部（冬時間）12/7 18:29。12/7は月曜なので前日は日曜→金曜
  assert.equal(usAt("2026-12-08 08:30"), "2026-12-07");
});

test("同梱の祝日表が来年分まで無ければ、更新を促す警告を出す", () => {
  const { holidayCoverageWarning } = require("../run-daily");
  assert.equal(holidayCoverageWarning(holidays, "2026-10-07"), null);   // 2027年まで入っている
  assert.equal(holidayCoverageWarning(holidays, "2026-12-31"), null);
  assert.match(holidayCoverageWarning(holidays, "2027-06-01"), /^::warning .*2028年がありません/);
});
