"use strict";
// 試験用: --require で読み込み、global.fetch を差し替える（外部へは接続しない）。
//   STUB_YAHOO_2Y   "fail"（Yahoo 2YY=F は404）／"frozen"（固定値の2点を返す）／"ok"（4.60 と 4.55）
//   STUB_TREASURY   "ok"（STUB_TREASURY_FILE の本文）／"timeout"／"404"
//   他の Yahoo（DXY・^TNX など）は妥当な2点を返す。それ以外（Twelve Data・カレンダー）は 400（再試行しない失敗）。FRED は『呼ばれたら』失敗を記録する
const fs = require("fs");
const log = (u) => process.env.FETCH_LOG && fs.appendFileSync(process.env.FETCH_LOG, u + "\n");
const yahoo = (closes) => new Response(JSON.stringify({ chart: { result: [{ indicators: { quote: [{ close: closes }] } }] } }), { status: 200 });
global.fetch = async (url) => {
  url = String(url); log(url);
  if (/stlouisfed/.test(url)) { const e = new Error("The operation was aborted due to timeout"); e.name = "TimeoutError"; throw e; }
  if (/home\.treasury\.gov/.test(url)) {
    const m = process.env.STUB_TREASURY || "ok";
    if (m === "timeout") { const e = new Error("The operation was aborted due to timeout"); e.name = "TimeoutError"; throw e; }
    if (m === "404") return new Response("not found", { status: 404 });
    return new Response(fs.readFileSync(process.env.STUB_TREASURY_FILE, "utf8"), { status: 200 });
  }
  if (/2YY%3DF/.test(url)) {
    const m = process.env.STUB_YAHOO_2Y || "fail";
    if (m === "ok") return yahoo([4.55, 4.6]);
    if (m === "frozen") return yahoo([4.775, 4.775]);
    return new Response("not found", { status: 404 });
  }
  if (/finance\.yahoo\.com/.test(url)) return yahoo([100, 101]);
  return new Response("x", { status: 400 });
};
