"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { simulate } = require("./prodsim");

// 米国だけ（または片方だけ）が休む日の前後を、本番の動き方（prodsim.js）でたどる（2026-12-02 追加）。
// 直す前の決まりでは、どの期間でも「判定できません」になる時間帯が出ていた（2026-11-13 の朝・11-28〜30 は実際にフィードで発生）。
// 聖金曜が開いた年は、取得の後に出た米の行を休場と取り違え、古い判定を最新として出す時間帯もあった。
const PERIODS = [
  ["退役軍人の日（2026-11-11 水）", "2026-11-09 10:00", "2026-11-17 12:00"],
  ["感謝祭（2026-11-26 木）・勤労感謝の日（11-23 月）", "2026-11-20 10:00", "2026-12-02 12:00"],
  ["クリスマス（2026-12-25 金）・年末年始", "2026-12-21 10:00", "2027-01-06 12:00"],
  ["聖金曜（2027-03-26。米国は不確か）", "2027-03-22 10:00", "2027-04-01 12:00"],
  ["ジューンティーンスの振替（2027-06-18 金。不確か）", "2027-06-14 10:00", "2027-06-24 12:00"],
  ["退役軍人の日（2027-11-11 木）・感謝祭（11-25 木）・勤労感謝の日（11-23 火）", "2027-11-08 10:00", "2027-12-01 12:00"],
];

for (const uncertainOpen of [true, false]) {
  test(`本番の動き方（米国の不確かな日が${uncertainOpen ? "開いた" : "閉じた"}場合）：休場日の前後で、フィードの判定が判定できませんにならず、古い判定を最新として出さない`, async () => {
    let relaxed = 0;
    for (const [name, from, to] of PERIODS) {
      const r = await simulate({ uncertainOpen, from, to });
      assert.deepEqual(r.unavailable.slice(0, 5), [], name);
      assert.deepEqual(r.staleAsFresh.slice(0, 5), [], name);
      assert.deepEqual(r.red, [], name);
      assert.ok(r.fetches >= 5, `${name}: 取得 ${r.fetches}回`);
      relaxed += r.relaxed;
    }
    // 両方が開いていた日までさかのぼる決まりを、実際に通っている（空振りの試験でない）
    assert.ok(relaxed > 50, `${relaxed}`);
  });
}
