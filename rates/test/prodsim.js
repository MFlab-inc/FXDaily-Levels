"use strict";
/**
 * 試験用：本番の動き方を、実物の run-daily.js（--if-stale・stable()・fetched_at・rates.json の読み書き）と
 * view.evaluate（フィードを作るときの見直し）で、1分きざみの時計を進めながらたどる（2026-12-02 追加）。
 *
 *   起動の時刻（UTC）：Intraday Snapshot は月〜金の毎時 :02・:17・:32・:47 と、日曜 21〜23時の同じ分（フィードを作る）。
 *   rates.yml（--if-stale）は、その3分後（workflow_run）と、月〜金の 00:40・00:55・01:00〜04:45 の15分ごと（schedule）。
 *   公表の時刻：米の D 日の値は米東部 18:00、日の D 日の値は次の『財務省の公表のある日』（日本の営業日から年末年始の休み 12/29〜1/3 を除く）の 9:30。
 *   外部への接続は、合成した米財務省CSV（年ごと）・財務省CSV（当月・全期間）・内閣府の祝日CSVを返す差し替えの fetch。
 *   米財務省のXMLは404（照合は未実施。判定は止めない）。
 *
 * 前提（試験の目的には十分だが、本番と違うところ）：
 *   ・起動の時刻は rates.yml・intraday.yml の cron を写したもの。cron を変えたら、ここも直す。daily.yml の起動は含めない。
 *   ・起動は遅れない。GitHub の schedule が遅れた日は、毎朝 9:40 の公表の後に「公表待ち」の時間ができる（この模擬では
 *     9:40 の rates.yml がすぐ取り直すので出ない）。
 *   ・取得の失敗は起こさない。米財務省のXMLは404だけ。年初の今年のファイルは「本文が空の200」だけ。
 *   ・「赤」は、フィードを作る時刻の view.evaluate の state で数える（本番の Assert rates freshness は取得の後に走る）。
 *
 * 返り値：
 *   unavailable   フィードの判定が「判定できません」だった時刻と理由
 *   staleAsFresh  判定はできるが、その時刻に本来作れた最新の金利差の日（米・日とも、期待する時刻〔米東部18:30・日本の9:40〕を
 *                 過ぎて公表済みの日のうち最新）より古い金利差で判定していた時刻（古いのに最新に見える判定）
 *   red           --check-fresh が赤（stale）になる時刻
 *   relaxed       表示時点の基準の日（required_date）が、米・日の期待する最新日の古い方より前だった時刻の数
 *                 （両方が開いていた日までさかのぼる決まりを実際に通ったか）
 *   fetches       外部へ接続した rates.yml の回数
 */
const fs = require("fs");
const os = require("os");
const path = require("path");
const { run } = require("../run-daily");
const view = require("../lib/view");
const cal = require("../lib/calendar");
const H = require("./helpers");
const { addDays, nyWallMs, parseUtcDatetime } = require("../../mtf/lib/ny-time");

const etMs = (d, hh, mm) => {
  const w = parseUtcDatetime(d) + (hh * 60 + mm) * 60000;
  for (const off of [4, 5]) { const u = w + off * 3600000; if (nyWallMs(u) === w) return u; }
  throw new Error(d);
};
const fmt = (t) => new Date(t + 9 * 3600000).toISOString().slice(0, 16).replace("T", " ");

async function simulate({ uncertainOpen = true, from, to }) {
  const holidays = H.holidays();
  // D日の値の公表は、次の「財務省の公表のある日」（営業日から年末年始の休み 12/29〜1/3 を除く）の 9:30
  const nextJp = (d) => {
    let x = addDays(d, 1);
    try { while (!cal.isMofPublishDay(x, holidays)) x = addDays(x, 1); } catch (e) { if (!(e instanceof cal.CalendarError)) throw e; return "2099-01-01"; }
    return x;
  };
  const US = [], JP = [];
  let k = 0;
  for (let d = "2025-01-02"; d <= "2027-12-31"; d = addDays(d, 1), k++) {
    const c = cal.usClosure(d);
    if (c === "open" || (c === "uncertain" && uncertainOpen)) US.push({ date: d, v: (4.5 + (k % 9) * 0.03).toFixed(2), pub: etMs(d, 18, 0), ready: etMs(d, 18, 30) });
    if (d >= "2025-12-01" && cal.isJpBusinessDay(d, holidays)) {
      const n = nextJp(d);
      JP.push({ date: d, v: (1.5 + (k % 7) * 0.02).toFixed(3), pub: H.jst(`${n} 09:30`), ready: H.jst(`${n} 09:40`) });
    }
  }
  const usHead = H.usCsvText().split("\n")[0];
  const i2 = usHead.split(",").indexOf('"2 Yr"');
  const usCsv = (year, t) => {
    const rows = US.filter((r) => r.date.startsWith(String(year)) && r.pub <= t).reverse();
    if (!rows.length) return "";
    const n = usHead.split(",").length;
    return [usHead, ...rows.map((r) => Array.from({ length: n }, (_, i) =>
      (i === 0 ? `${r.date.slice(5, 7)}/${r.date.slice(8, 10)}/${r.date.slice(0, 4)}` : i === i2 ? r.v : "4.00")).join(","))].join("\n") + "\n";
  };
  // 財務省CSVは Shift_JIS。見出しの2行は実物のファイルから取り、データの行（ASCII）を足す
  const headerBytes = (buf) => { let n = 0, i = 0; for (; i < buf.length && n < 2; i++) if (buf[i] === 0x0a) n++; return buf.subarray(0, i); };
  const monthHead = headerBytes(H.mofMonthBytes()), allHead = headerBytes(H.mofAllBytes());
  const wareki = (d) => `R${Number(d.slice(0, 4)) - 2018}.${Number(d.slice(5, 7))}.${Number(d.slice(8, 10))}`;
  const mofRows = (rows) => rows.map((r) => `${wareki(r.date)},1.0,${r.v},${Array(13).fill("1.0").join(",")}`).join("\r\n") + "\r\n";
  const mofMonth = (t) => {
    const pub = JP.filter((r) => r.pub <= t);
    const m = (pub.length ? pub[pub.length - 1].date : "").slice(0, 7);
    return Buffer.concat([monthHead, Buffer.from(mofRows(pub.filter((r) => r.date.startsWith(m))))]);
  };
  const mofAll = (t) => Buffer.concat([allHead, Buffer.from(mofRows(JP.filter((r) => r.pub <= t)))]);
  const cao = fs.readFileSync(path.join(H.ROOT, "jp-holidays.csv"));

  let now = 0, netCalls = 0;
  const fetchImpl = async (url) => {
    netCalls++;
    const m = /par-yield-curve-rates-(\d{4})\.csv$/.exec(url);
    if (m) return new Response(usCsv(Number(m[1]), now), { status: 200 });
    if (H.isUsXmlUrl(url)) return new Response("not found", { status: 404 });
    if (url.includes("jgbcm_all.csv")) return new Response(mofAll(now), { status: 200 });
    if (url.includes("jgbcm.csv")) return new Response(mofMonth(now), { status: 200 });
    if (url.includes("syukujitsu.csv")) return new Response(cao, { status: 200 });
    return new Response("not found", { status: 404 });
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rates-prodsim-"));
  const go = (t, argv) => { now = t; return run({ argv, nowMs: t, fetchImpl, sleep: async () => {}, dataDir: dir, log: () => {}, env: {} }); };
  const ideal = (t) => {
    const u = new Set(US.filter((r) => r.ready <= t).map((r) => r.date));
    const j = JP.filter((r) => r.ready <= t && u.has(r.date));
    return j.length ? j[j.length - 1].date : null;
  };

  const out = { unavailable: [], staleAsFresh: [], red: [], relaxed: 0, fetches: 0 };
  try {
    await go(H.jst(from), []);
    for (let t = H.jst(from) + 60000; t < H.jst(to); t += 60000) {
      const u = new Date(t), wd = u.getUTCDay(), hh = u.getUTCHours(), mm = u.getUTCMinutes();
      const active = (wd >= 1 && wd <= 5) || (wd === 0 && hh >= 21);
      if (active && [2, 17, 32, 47].includes(mm)) {
        const saved = JSON.parse(fs.readFileSync(path.join(dir, "rates.json"), "utf8"));
        const ev = view.evaluate(saved, t, holidays);
        if (ev.state === "stale") out.red.push(fmt(t));
        const v = ev.view;
        if (v.us2y.required_date && v.us2y.required_date < [v.us2y.expected_date, v.jp2y.expected_date].sort()[0]) out.relaxed++;
        if (!v.judgment.available) out.unavailable.push(`${fmt(t)} ${ev.state}: ${ev.reasons.join("／") || v.judgment.reason}`);
        else {
          const id = ideal(t);
          if (id && v.judgment.basis.date < id) out.staleAsFresh.push(`${fmt(t)} 判定の日 ${v.judgment.basis.date}・作れた日 ${id}`);
        }
      }
      const cron = wd >= 1 && wd <= 5 && ((hh === 0 && (mm === 40 || mm === 55)) || (hh >= 1 && hh <= 4 && mm % 15 === 0));
      if ((active && [5, 20, 35, 50].includes(mm)) || cron) {
        const before = netCalls;
        await go(t, ["--if-stale"]);
        if (netCalls > before) out.fetches++;
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return out;
}

module.exports = { simulate };
