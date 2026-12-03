"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { buildSnapshot } = require("../lib/snapshot");
const C = require("../lib/calc");
const H = require("./helpers");
const cfgRates = require("../config");
const cal = require("../lib/calendar");
const view = require("../lib/view");
const { latestCommonOpenDay } = require("../lib/snapshot");
const { addDays, toJstIso } = require("../../mtf/lib/ny-time");

const holidays = H.holidays();
const NOW = H.jst("2026-10-07 10:00"); // 水曜の朝。米2年・日2年とも 10/6 分が最新のはず
const us = H.usRows(), usXml = H.usXmlRows(), jp = H.jpRows();
const input = (over = {}) => ({
  nowMs: NOW, holidays, prev: null,
  us: { rows: us, xml: { rows: usXml }, fetchedAt: "t" },
  jp: { rows: jp, lastModified: "Tue, 06 Oct 2026 23:30:14 GMT", fetchedAt: "t" },
  ...over,
});

test("平常：米・日とも 10/6 まで揃い、判定できる（10/6 は金利差の5営業日差 −5.4bp → はっきりしない）", () => {
  const s = buildSnapshot(input());
  assert.deepEqual(s.errors, []);
  assert.equal(s.us2y.date, "2026-10-06"); assert.equal(s.us2y.value, 4.79);
  assert.equal(s.jp2y.date, "2026-10-06"); assert.equal(s.jp2y.value, 1.93);
  assert.equal(s.us2y.fresh, true); assert.equal(s.jp2y.fresh, true);
  assert.equal(s.us2y.xml_check.status, "match");
  assert.deepEqual(s.spread, { date: "2026-10-06", value: 2.86, unit: "%pt", definition: "米2年 − 日2年（両方に値がある日だけ）" });
  assert.equal(s.change_5d.us.value_bp, -10); assert.equal(s.change_5d.jp.value_bp, -4.6); assert.equal(s.change_5d.spread.value_bp, -5.4);
  assert.equal(s.change_5d.spread.base_date, "2026-09-29");
  assert.deepEqual(
    { available: s.judgment.available, label: s.judgment.label, threshold_bp: s.judgment.threshold_bp },
    { available: true, label: "はっきりしない", threshold_bp: 10 },
  );
});

// 判定の境界：金利差の5営業日差を、最新日の米2年を動かして −10.0 / −9.9 / +10.0 / +9.9bp にする
test("境界（±10bp、境界を含む）：−10.0bp は円高方向、−9.9bp ははっきりしない、+10.0bp は円安方向、+9.9bp ははっきりしない", () => {
  const base = buildSnapshot(input()).change_5d.spread; // −5.4bp（−54ミリ%）
  assert.equal(base.value_bp, -5.4);
  const label = (shiftMilli) => {
    const rows = us.map((r) => (r.date === "2026-10-06" ? { ...r, milli: r.milli + shiftMilli } : r));
    const s = buildSnapshot(input({ us: { rows, xml: { rows: usXml.map((r) => (r.date === "2026-10-06" ? { ...r, milli: r.milli + shiftMilli } : r)) }, fetchedAt: "t" } }));
    return [s.change_5d.spread.value_bp, s.judgment.label];
  };
  assert.deepEqual(label(-46), [-10, "円高方向"]);        // −54 −46 = −100ミリ% = −10.0bp
  assert.deepEqual(label(-45), [-9.9, "はっきりしない"]);
  assert.deepEqual(label(154), [10, "円安方向"]);         // −54 +154 = +100ミリ% = +10.0bp
  assert.deepEqual(label(153), [9.9, "はっきりしない"]);
  assert.equal(C.classify(-100, 10), "円高方向"); assert.equal(C.classify(100, 10), "円安方向");
  assert.equal(C.classify(-99, 10), "はっきりしない"); assert.equal(C.classify(99, 10), "はっきりしない");
});

test("日2年が古い（10/5まで）：判定は「判定できません」。値と日付は出し、理由に期待する日付を書く", () => {
  const s = buildSnapshot(input({ jp: { rows: jp.filter((r) => r.date <= "2026-10-05"), lastModified: null, fetchedAt: "t" } }));
  assert.equal(s.judgment.available, false);
  assert.equal(s.judgment.label, "判定できません");
  assert.match(s.judgment.reason, /日2年が最新の営業日（期待 2026-10-06）まで更新されていません（最新 2026-10-05）/);
  assert.equal(s.jp2y.fresh, false); assert.equal(s.us2y.fresh, true);
  assert.equal(s.jp2y.date, "2026-10-05");
  assert.deepEqual(s.errors, []); // 取得の失敗ではない（公表待ちの候補）
  assert.equal(s.notFresh, true);
});

test("米2年が古い（10/5まで）：判定は「判定できません」", () => {
  const s = buildSnapshot(input({ us: { rows: us.filter((r) => r.date <= "2026-10-05"), xml: { rows: usXml }, fetchedAt: "t" } }));
  assert.equal(s.judgment.label, "判定できません");
  assert.match(s.judgment.reason, /米2年が最新の営業日（期待 2026-10-06）まで更新されていません（最新 2026-10-05）/);
});

test("片方の取得に失敗：前回の値を stale として残し、判定は「判定できません」。成功した側は更新する", () => {
  const prev = buildSnapshot(input({ nowMs: H.jst("2026-10-06 10:00"), us: { rows: us.filter((r) => r.date <= "2026-10-05"), xml: { rows: usXml }, fetchedAt: "prev" }, jp: { rows: jp.filter((r) => r.date <= "2026-10-05"), lastModified: null, fetchedAt: "prev" } }));
  assert.equal(prev.judgment.available, true); // 前日の朝は健全だった
  const s = buildSnapshot(input({ prev, us: { error: "米財務省CSVの取得・解析に失敗: HTTP 503" } }));
  assert.equal(s.us2y.stale, true);
  assert.equal(s.us2y.date, "2026-10-05");           // 前回の値のまま
  assert.equal(s.us2y.fetched_at, "prev");
  assert.equal(s.jp2y.date, "2026-10-06");            // 日は更新された
  assert.equal(s.jp2y.stale, false);
  assert.equal(s.judgment.available, false);
  assert.match(s.judgment.reason, /米2年は取得に失敗したため前回の値のまま/);
  assert.match(s.errors.join("\n"), /us2y: 米財務省CSVの取得・解析に失敗/);
  assert.equal(s.spread, null); assert.equal(s.change_5d, null);
});

test("失敗した側に前回の値が無ければ、値なし（null）で判定できません", () => {
  const s = buildSnapshot(input({ jp: { error: "財務省の国債金利情報の取得・解析に失敗: HTTP 404" } }));
  assert.equal(s.jp2y, null);
  assert.equal(s.judgment.label, "判定できません");
  assert.match(s.judgment.reason, /日2年の値がありません/);
});

test("財務省のCSVとXMLで値が違えば、判定できません（照合の不一致）", () => {
  const bad = usXml.map((r) => (r.date === "2026-10-06" ? { ...r, milli: 4800 } : r));
  const s = buildSnapshot(input({ us: { rows: us, xml: { rows: bad }, fetchedAt: "t" } }));
  assert.equal(s.us2y.xml_check.status, "mismatch");
  assert.deepEqual(s.us2y.xml_check.mismatches, [{ date: "2026-10-06", csv: 4.79, xml: 4.8 }]);
  assert.equal(s.judgment.label, "判定できません");
  assert.match(s.errors.join("\n"), /CSVとXMLで値が一致しません/);
});

test("XMLを取得できなかった場合は照合を「未実施」と記録する（CSVの採用は止めない）", () => {
  const s = buildSnapshot(input({ us: { rows: us, xml: { error: "HTTP 500" }, fetchedAt: "t" } }));
  assert.equal(s.us2y.xml_check.status, "unavailable");
  assert.equal(s.judgment.available, true);
});

test("履歴に穴（開いているはずの日の行が無い）があれば、5営業日差が正しく出せないので判定できません", () => {
  const s = buildSnapshot(input({ jp: { rows: jp.filter((r) => r.date !== "2026-09-30"), lastModified: null, fetchedAt: "t" } }));
  assert.equal(s.judgment.label, "判定できません");
  assert.match(s.errors.join("\n"), /jp2y: 履歴に欠けた営業日があります（2026-09-30）/);
  const s2 = buildSnapshot(input({ us: { rows: us.filter((r) => r.date !== "2026-09-30"), xml: { rows: usXml }, fetchedAt: "t" } }));
  assert.match(s2.errors.join("\n"), /us2y: 履歴に欠けた営業日があります（2026-09-30）/);
});

test("祝日表に今年が無ければ、営業日を決められず判定できません（取得の問題として記録する）", () => {
  const s = buildSnapshot(input({ nowMs: H.jst("2028-01-05 10:00") }));
  assert.equal(s.judgment.label, "判定できません");
  assert.match(s.errors.join("\n"), /calendar: 祝日表に2028年が無い/);
});

test("祝日をまたぐ週（10/12 は日米の休場）：10/13 の朝は、米2年が10/9、日2年が10/9 でも最新と判定する", () => {
  // 実データは 10/6 までなので、10/7〜10/9 の行を合成して、10/13（火）の朝の状態を作る
  const addUs = [["2026-10-07", 4790], ["2026-10-08", 4800], ["2026-10-09", 4810]].map(([date, milli]) => ({ date, milli }));
  const addJp = [["2026-10-07", 1940], ["2026-10-08", 1950], ["2026-10-09", 1960]].map(([date, milli]) => ({ date, milli }));
  const s = buildSnapshot(input({
    nowMs: H.jst("2026-10-13 10:00"),
    us: { rows: [...us, ...addUs], xml: { rows: [...usXml, ...addUs] }, fetchedAt: "t" },
    jp: { rows: [...jp, ...addJp], lastModified: null, fetchedAt: "t" },
  }));
  assert.deepEqual(s.errors, []);
  assert.equal(s.us2y.expected_date, "2026-10-09"); assert.equal(s.jp2y.expected_date, "2026-10-09");
  assert.equal(s.judgment.available, true);
  // 月曜 10/12 の朝は、日2年の10/9分はまだ出ていない（10/13 9:30頃に公表）。期待は 10/8
  const mon = buildSnapshot(input({
    nowMs: H.jst("2026-10-12 10:00"),
    us: { rows: [...us, ...addUs], xml: { rows: [...usXml, ...addUs] }, fetchedAt: "t" },
    jp: { rows: [...jp, ...addJp.filter((r) => r.date <= "2026-10-08")], lastModified: null, fetchedAt: "t" },
  }));
  assert.equal(mon.jp2y.expected_date, "2026-10-08"); assert.equal(mon.us2y.expected_date, "2026-10-09");
  assert.equal(mon.judgment.available, true);
  assert.equal(mon.spread.date, "2026-10-08"); // 金利差は両方に値がある日（日2年の最新）
});

test("XML照合：判定に使う日付（最新日・5営業日前の日）がXMLにあって同じ値のときだけ match", () => {
  const s = buildSnapshot(input());
  assert.deepEqual({ status: s.us2y.xml_check.status, compared: s.us2y.xml_check.compared }, { status: "match", compared: 68 });
  assert.equal(s.us2y.xml_check.missing_in_xml, undefined);
});

test("XML照合：XMLが古く（最新日が無く）ても、共通の日が一致していれば match にはしない。incomplete（判定は止めない）", () => {
  const lag = usXml.filter((r) => r.date <= "2026-10-02");
  const s = buildSnapshot(input({ us: { rows: us, xml: { rows: lag }, fetchedAt: "t" } }));
  assert.equal(s.us2y.xml_check.status, "incomplete");
  assert.deepEqual(s.us2y.xml_check.missing_in_xml, ["2026-10-06"]);
  assert.ok(s.us2y.xml_check.compared > 0);
  assert.equal(s.judgment.available, true);       // 照合できていないだけ。判定は止めない（SPEC 2節）
  assert.deepEqual(s.errors, []);
});

test("XML照合：共通の日が1日も無ければ match にしない", () => {
  const s = buildSnapshot(input({ us: { rows: us, xml: { rows: [{ date: "2020-01-02", milli: 1500 }] }, fetchedAt: "t" } }));
  assert.equal(s.us2y.xml_check.status, "incomplete");
  assert.equal(s.us2y.xml_check.compared, 0);
});

test("XML照合：5営業日前の日がXMLに無い場合も incomplete（その値も判定に使うため）", () => {
  const noBase = usXml.filter((r) => r.date !== "2026-09-29");
  const s = buildSnapshot(input({ us: { rows: us, xml: { rows: noBase }, fetchedAt: "t" } }));
  assert.equal(s.us2y.xml_check.status, "incomplete");
  assert.deepEqual(s.us2y.xml_check.missing_in_xml, ["2026-09-29"]);
});

test("全期間ファイルを取得できず当月だけ（行が足りない）：判定できません。取得の問題として記録する", () => {
  const month = jp.filter((r) => r.date >= "2026-10-01");
  const s = buildSnapshot(input({ jp: { rows: month, lastModified: null, fetchedAt: "t", partial: "全期間ファイルを取得できませんでした: HTTP 503" } }));
  assert.equal(s.judgment.label, "判定できません");
  assert.match(s.errors.join("\n"), /jp2y: 全期間ファイルを取得できませんでした: HTTP 503/);
});

test("週末：金曜に取った状態（米・日とも木曜まで）は、米の金曜分が出ていても、金利差を作れる最新日（木曜）まであるので古くない", () => {
  // 10/8(木)までの行を用意し、10/10(土)12:00 に作る。米の期待は金曜10/9、日の期待は木曜10/8
  const add = [["2026-10-07", 4790], ["2026-10-08", 4800]].map(([date, milli]) => ({ date, milli }));
  const s = buildSnapshot(input({
    nowMs: H.jst("2026-10-10 12:00"),
    us: { rows: [...us, ...add], xml: { rows: [...usXml, ...add] }, fetchedAt: "t" },
    jp: { rows: [...jp, ...add.map((r) => ({ ...r, milli: r.milli - 2900 }))], lastModified: null, fetchedAt: "t" },
  }));
  assert.equal(s.us2y.expected_date, "2026-10-09"); assert.equal(s.jp2y.expected_date, "2026-10-08");
  assert.equal(s.us2y.required_date, "2026-10-08");
  assert.equal(s.us2y.fresh, true); assert.equal(s.judgment.available, true, s.judgment.reason);
  assert.equal(s.spread.date, "2026-10-08");
});

// ---- 米国だけが休む日をまたぐとき（2026-12-02 追加。本番の動き方でたどる試験は holiday-windows.test.js） ----
// 実データ（10/6 まで）の後ろに、10/7〜 の行を合成する。米は米国債市場の開く日、日は日本の営業日だけ。
// uncertainOpen：米国の「不確か」な日（聖金曜など）を、開いていた（行がある）ものとして作るか
function synth(to, { uncertainOpen = true } = {}) {
  const addUs = [], addJp = [];
  let k = 0;
  for (let d = "2026-10-07"; d <= to; d = addDays(d, 1), k++) {
    const c = cal.usClosure(d);
    if (c === "open" || (c === "uncertain" && uncertainOpen)) addUs.push({ date: d, milli: 4790 + (k % 7) * 10 });
    if (cal.isJpBusinessDay(d, holidays)) addJp.push({ date: d, milli: 1930 + (k % 5) * 10 });
  }
  return { usAll: [...us, ...addUs], jpAll: [...jp, ...addJp] };
}
const upTo = (rows, d) => rows.filter((r) => r.date <= d);
// now の時刻に取得した状態（fetched_at も now）
const at = (now, usTo, jpTo, all) => buildSnapshot(input({
  nowMs: H.jst(now),
  us: { rows: upTo(all.usAll, usTo), xml: { rows: upTo(all.usAll, usTo) }, fetchedAt: toJstIso(H.jst(now)) },
  jp: { rows: upTo(all.jpAll, jpTo), lastModified: null, fetchedAt: toJstIso(H.jst(now)) },
}));
// buildSnapshot の結果を、保存される rates.json の形にする（view.evaluate に渡すため）
const asSaved = (s) => ({ schema: view.SCHEMA, us2y: s.us2y, jp2y: s.jp2y, spread: s.spread, change_5d: s.change_5d, judgment: s.judgment, generation: { errors: s.errors } });
const savedFixture = (name) => JSON.parse(H.fixtureText(name));

test("米・日の両方が開いていた最新の日：休場日・祝日・不確かな日をさかのぼる", () => {
  assert.equal(latestCommonOpenDay("2026-11-25", new Set(), holidays), "2026-11-25"); // 両方とも開く日はそのまま
  assert.equal(latestCommonOpenDay("2026-11-26", new Set(), holidays), "2026-11-25"); // 感謝祭（米だけ休場）
  assert.equal(latestCommonOpenDay("2026-11-23", new Set(), holidays), "2026-11-20"); // 勤労感謝の日（日本だけ休み）→ 金曜
  assert.equal(latestCommonOpenDay("2026-11-11", new Set(), holidays), "2026-11-10"); // 退役軍人の日（米だけ休場）
  assert.equal(latestCommonOpenDay("2027-01-01", new Set(), holidays), "2026-12-30"); // 年末年始（日本は 12/31〜1/3 が休み。米は元日が休場）
  // 聖金曜（2027-03-26。米国は不確か）：米の行があれば開いていた日、無ければさかのぼる
  assert.equal(latestCommonOpenDay("2027-03-26", new Set(["2027-03-26"]), holidays), "2027-03-26");
  assert.equal(latestCommonOpenDay("2027-03-26", new Set(), holidays), "2027-03-25");
  // 確かめた時刻（checkedAtMs）に、その日の公表（米東部18:30）から24時間たっていなければ、行が無くても休場とはみなさない
  assert.equal(latestCommonOpenDay("2027-03-26", new Set(), holidays, H.jst("2027-03-28 07:29")), "2027-03-26"); // 米東部 3/27 18:29
  assert.equal(latestCommonOpenDay("2027-03-26", new Set(), holidays, H.jst("2027-03-28 07:30")), "2027-03-25"); // ちょうど24時間
});

test("実際に保存された rates.json：退役軍人の日（2026-11-11 水）の 9:51 に取った状態は、11/13（金）の朝も判定できる", () => {
  // 米11/10・日11/10。本番では 9:40 前に取りに行かないため、11/13 の 9:40 までこの状態のまま（11/12 は取り直していない）
  const saved = savedFixture("rates-saved-2026-11-11.json");
  assert.deepEqual([saved.us2y.date, saved.jp2y.date, saved.judgment.basis.date], ["2026-11-10", "2026-11-10", "2026-11-10"]);
  for (const now of ["2026-11-12 10:00", "2026-11-13 08:35", "2026-11-13 09:35"]) {
    const v = view.evaluate(saved, H.jst(now), holidays);
    // 直す前は 11/13 08:35〜09:35 が「米2年・日2年が最新の営業日（期待 2026-11-11）まで…」で公表待ち（フィードで実際に発生）
    assert.equal(v.state, "ok", `${now} ${v.reasons.join("／")}`);
    assert.equal(v.view.judgment.available, true, now);
    assert.equal(v.view.us2y.required_date, "2026-11-10", now);
  }
  // 9:40 を過ぎると、日の11/12分が公表されるので、取り直すまでは公表待ち（今までと同じ）
  assert.equal(view.evaluate(saved, H.jst("2026-11-13 09:45"), holidays).state, "pending");
});

test("実際に保存された rates.json：感謝祭（2026-11-26 木）の 9:51 に取った状態は、11/30（月）の 9:40 まで判定できる", () => {
  // 米11/25・日11/25。金曜（required は 11/25）も土曜以降（米・日の古い方は 11/26 で米が休場 → 11/25）も取りに行かない
  const saved = savedFixture("rates-saved-2026-11-26.json");
  assert.deepEqual([saved.us2y.date, saved.jp2y.date, saved.judgment.basis.date], ["2026-11-25", "2026-11-25", "2026-11-25"]);
  for (const now of ["2026-11-27 12:00", "2026-11-28 08:47", "2026-11-28 10:57", "2026-11-29 20:00", "2026-11-30 09:35"]) {
    const v = view.evaluate(saved, H.jst(now), holidays);
    assert.equal(v.state, "ok", `${now} ${v.reasons.join("／")}`);
    assert.equal(v.view.judgment.available, true, now);
  }
  assert.equal(view.evaluate(saved, H.jst("2026-11-30 09:45"), holidays).state, "pending");
});

test("感謝祭の後の土曜に取り直した場合（米11/27・日11/26）も、金利差（両方がある11/25まで）で判定できる", () => {
  const all = synth("2026-11-27");
  const s = at("2026-11-28 10:00", "2026-11-27", "2026-11-26", all);
  assert.equal(s.us2y.expected_date, "2026-11-27"); assert.equal(s.jp2y.expected_date, "2026-11-26");
  assert.equal(s.us2y.required_date, "2026-11-25"); // 直す前は 11/26（米が休んだ日）で、金利差が届かず判定できませんだった
  assert.equal(s.us2y.fresh, true); assert.equal(s.jp2y.fresh, true);
  assert.deepEqual(s.errors, []);
  assert.equal(s.judgment.available, true, s.judgment.reason);
  assert.equal(s.spread.date, "2026-11-25");
  // 5営業日差は、両方に値がある日で数える（11/23 は日本の祝日なので数えない）
  assert.deepEqual([s.judgment.basis.date, s.judgment.basis.base_date], ["2026-11-25", "2026-11-17"]);
  const mon = at("2026-11-30 10:00", "2026-11-27", "2026-11-27", all);
  assert.equal(mon.judgment.available, true, mon.judgment.reason);
  assert.equal(mon.spread.date, "2026-11-27");
});

test("米だけ休場の日をまたいでも、金利差を作れる日まで届いていなければ、今までどおり判定できません", () => {
  const all = synth("2026-11-27");
  // 感謝祭の後の土曜。金利差を作れる最新の日は 11/25。日2年が 11/24 まで
  const jpOld = at("2026-11-28 10:00", "2026-11-27", "2026-11-24", all);
  assert.equal(jpOld.judgment.available, false);
  assert.match(jpOld.judgment.reason, /日2年が最新の営業日（期待 2026-11-25）まで更新されていません（最新 2026-11-24）/);
  // 米2年が 11/24 まで
  const usOld = at("2026-11-28 10:00", "2026-11-24", "2026-11-26", all);
  assert.equal(usOld.judgment.available, false);
  assert.match(usOld.judgment.reason, /米2年が最新の営業日（期待 2026-11-25）まで更新されていません（最新 2026-11-24）/);
  // 表示時点でも同じ（保存済みの状態が 11/24 までなら、土曜の朝は古い）
  const v = view.evaluate(asSaved(at("2026-11-26 10:00", "2026-11-24", "2026-11-25", all)), H.jst("2026-11-28 10:00"), holidays);
  assert.notEqual(v.state, "ok");
  assert.match(v.reasons.join("／"), /米2年が最新の営業日（期待 2026-11-25）まで更新されていません（最新 2026-11-24）/);
});

test("米国の不確かな日（聖金曜 2027-03-26）：表示時点では、取得した時刻に確かめていない日を休場とみなさない", () => {
  // 金曜 9:50 に取った状態（米・日とも木曜 3/25 まで）。この時点では、金曜の米の値はまだ出ていない
  const open = synth("2027-03-31", { uncertainOpen: true });
  const fri = asSaved(at("2027-03-26 09:50", "2027-03-25", "2027-03-25", open));
  assert.equal(fri.judgment.basis.date, "2027-03-25");
  // 土曜〜月曜 9:40 前：日の金曜分はまだ公表前なので、木曜の金利差が最新（判定できる）
  assert.equal(view.evaluate(fri, H.jst("2027-03-29 09:35"), holidays).state, "ok");
  // 月曜 9:40 以降：日の金曜分が公表された。金曜に米国が開いていたかは、取得した時刻（金曜 9:50）には確かめられていないので、
  // 木曜の判定を最新とはしない（直す前は、24時間を「今」から数えて休場とみなし、木曜の判定を最新として出していた）
  const mon = view.evaluate(fri, H.jst("2027-03-29 09:47"), holidays);
  assert.notEqual(mon.state, "ok");
  assert.equal(mon.view.us2y.required_date, "2027-03-26");
  // 取り直すと：開いていた年は金曜の金利差で判定できる
  const s = at("2027-03-29 09:50", "2027-03-26", "2027-03-26", open);
  assert.equal(s.judgment.available, true, s.judgment.reason);
  assert.equal(s.spread.date, "2027-03-26");
  // 閉じていた年は、取り直した時刻に24時間たっているので休場とみなし、木曜の金利差で判定できる。翌朝（火曜）も判定できる
  // （月曜 9:50 の時点で公表済みなのは、米は 3/25 まで〔3/29 分は日本時間の火曜 7:00〕、日は 3/26 まで）
  const closed = synth("2027-03-31", { uncertainOpen: false });
  const s2 = at("2027-03-29 09:50", "2027-03-25", "2027-03-26", closed);
  assert.equal(s2.judgment.available, true, s2.judgment.reason);
  assert.equal(s2.spread.date, "2027-03-25");
  for (const now of ["2027-03-30 07:35", "2027-03-30 08:35", "2027-03-30 09:35"]) {
    const tue = view.evaluate(asSaved(s2), H.jst(now), holidays);
    assert.equal(tue.state, "ok", `${now} ${tue.reasons.join("／")}`); // 直す前は「米2年が最新の営業日（期待 2027-03-26）まで…」で公表待ち
  }
  // 米2年の取得に失敗して前回の値のまま（stale）のときは、取得した時刻を使わず今から数える（取得の時刻が確かめた時刻にならないため）
  const staleFri = { ...fri, us2y: { ...fri.us2y, stale: true } };
  const sv = view.evaluate(staleFri, H.jst("2027-03-29 09:47"), holidays);
  assert.equal(sv.view.us2y.required_date, "2027-03-25"); // 今から数えると金曜は休場とみなす（fetched_at から数えると 3/26）
  assert.notEqual(sv.state, "ok"); // stale なので、どちらにしても判定できません
});

test("2026-11〜2027-12 の1時間ごと：米・日とも期待する日まで値があれば、いつでも判定できる（米国の不確かな日が開いた場合・閉じた場合）", () => {
  const opts = { readyMin: cfgRates.US_READY_ET_MIN, uncertainClosedAfterHours: cfgRates.UNCERTAIN_US_CLOSED_AFTER_HOURS };
  for (const uncertainOpen of [true, false]) {
    const all = synth("2027-12-31", { uncertainOpen });
    const usSet = new Set(all.usAll.map((r) => r.date));
    const bad = [];
    let n = 0;
    for (let t = H.jst("2026-11-01 00:00"); t < H.jst("2028-01-01 00:00"); t += 3600000, n++) {
      const usTo = cal.expectedUsLatest(t, usSet, opts), jpTo = cal.expectedJpLatest(t, holidays, cfgRates.JP_READY_JST_MIN);
      const s = buildSnapshot(input({
        nowMs: t,
        us: { rows: upTo(all.usAll, usTo), xml: { rows: upTo(all.usAll, usTo) }, fetchedAt: "t" },
        jp: { rows: upTo(all.jpAll, jpTo), lastModified: null, fetchedAt: "t" },
      }));
      if (!s.judgment.available) bad.push(`${new Date(t + 9 * 3600000).toISOString().slice(0, 13)}JST: ${s.judgment.reason}`);
    }
    assert.ok(n > 10000);
    assert.deepEqual(bad.slice(0, 5), [], `不確かな日が${uncertainOpen ? "開いた" : "閉じた"}場合`);
  }
});
