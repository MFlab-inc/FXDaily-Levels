# 米国の10年の実質金利 仕様書

- 版：v1.0（2026-12-07）
- 目的：米国の10年の実質金利を、米財務省の公開データから毎日自動で `data/real-yield.json` に出す。swing-flow の記事の金（XAU/USD）の「外れるサイン」（「実質金利が◯%を下回る」など）の確認と、週初記事の根拠の数字に使う。それまでは、記事を作るスレッドが毎朝 ALFRED（セントルイス連銀のデータサイト）の DFII10（FRB の H.15 の10年の実質金利）を手で確かめていた。
- 範囲：値・日付・直近の履歴・出典を出すだけ。**取引可否の判定（swing-flow の `risk_self.py`・`history.classify_global_status()`）には使わない**。フィード（`gpt-feed.*`）にも載せない（読む側は `data/real-yield.json` を直接読む）。
- 既存の `rates/`（日米2年金利）・`risk/`（取引可否の指標）とは別のファイル・別のワークフローにした。部品（`rates/lib/parse.js` の `parseMilli`・`splitCsvLine`、`rates/lib/calendar.js` の米国の暦、`rates/lib/http.js` の `httpGet`、`rates/config.js` の米東部18:30〈`US_READY_ET_MIN`〉・開くか決まらない日の24時間〈`UNCERTAIN_US_CLOSED_AFTER_HOURS`〉と、`httpGet` を通じて同じファイルの再試行の間隔・User-Agent〈`FXDaily-Levels-rates/1.0`〉、`mtf/lib/ny-time.js`）を読み込むだけで、それらのファイルと `rates.json`・`risk.json` は変えていない。`risk.json` は記事の作成を止める判定に使われており、表示だけの値の取得の失敗や待ちを、その判定に混ぜないため。

## 1. 用語

| 語 | 意味 |
|---|---|
| 10年の実質金利 | 米財務省 Daily Treasury Par Real Yield Curve Rates の `10 YR`（%）。物価連動国債（TIPS）の利回りから作る、物価の上昇分を除いた10年の利回り（par real yield） |
| 待っている米国の日付 | 米東部18:30を過ぎた、米国債市場の最新の営業日（`rates/lib/calendar.js` の `expectedUsLatest`。`rates/` の米2年・`risk/` の米国債の値動きと同じ暦。休場は飛ばし、開くか前もって決まらない日〈聖金曜など〉は、行があれば開いていた日、行が無いまま24時間たてば休場とみなす） |

## 2. 取得先

| 項目 | 内容 |
|---|---|
| 一次 | 米財務省の**年ごとのCSV** `https://home.treasury.gov/resource-center/data-chart-center/interest-rates/daily-treasury-rate-archives/par-real-yield-curve-rates-<年>.csv`。2026-12-07 に確認：1行目 `Date,"5 YR","7 YR","10 YR","20 YR","30 YR"`、日付 `MM/DD/YYYY`、値は小数2桁の %、新しい日付が先頭。2025年・2026年のファイルがある。名目の金利（`par-yield-curve-rates-<年>.csv`。`rates/`・`risk/` が使う）と同じ置き場で、米財務省が 2026-12-01（米東部）にページを作り替えた後の取得先（`rates/SPEC.md` 2節） |
| 値の確認 | 2026-11-27〜12-03 の5日（2.79・2.78・2.88・2.91・2.95）が、ALFRED（セントルイス連銀のデータサイト）の DFII10（FRB の H.15 の10年の実質金利。ページの最終更新は 2026-12-04 15:16 CST）と一致した（2026-12-07 に照合）。PR の live-check（GitHub Actions からの実際の取得）では、2026-09-09〜12-04 の60日分を取得でき、記事に使ってきた値（11/13 2.91・11/20 2.77・11/23 と 11/24 2.79・11/25 2.73）とも一致した |
| XML | 同じ置き場に `par-real-yield-curve-rates-<年>.xml`（Atomフィード。題は `DailyTreasuryRealYieldCurveRateData`。2026-12-07 に確認）もあるが、10年の値の要素名を確かめていないので使わない（CSVが取れないときの代わりにしていない。表示だけの値のため） |
| **FRED・ALFRED は使わない** | FRED の規約に自動取得（scraping等）の禁止の文があるため（`rates/SPEC.md` 2節・`risk/` と同じ扱い）。ALFRED は人が確かめるときだけ |

形式が想定と違うとき（列名・日付・値・重複・値が −10% 以下か 10% 以上）は、黙って捨てずに取得の失敗として扱う（5節）。列名は大文字の `10 YR` で、名目の金利のファイル（`10 Yr`）を取り違えると列名の確認で失敗する。

## 3. 計算と出力（`data/real-yield.json`、`schema: "fxdaily-levels/real-yield/v1"`）

| キー | 内容 |
|---|---|
| `as_of` | 作った時刻（日本時間） |
| `real_10y.date`・`value`・`unit` | 最新の値のある日（米国の日付）、値（%。CSV の小数2桁をそのまま数にしたもの。例 2.9 は 2.90%）、`%` |
| `real_10y.column` | `10 YR` |
| `real_10y.source_url` | 最新の値を取ったファイル（年ごと）の URL（年初に前の年の値が最新なら、前の年のファイル） |
| `real_10y.last_modified` | そのファイルの Last-Modified（米財務省の応答の見出し。無ければ null）。実質金利のファイルが何時に更新されるかを後で確かめるため（4節） |
| `real_10y.history` | 値のある日の直近60日の `{date, value}`（古い順）。今年のファイルで60日に足りないとき（1〜3月ごろ）は前の年のファイルも取る。前の年のファイルが取れないときは、今年の値があれば今年の分だけの短い履歴にして知らせる（今年の値も無ければ失敗。5節） |
| `real_10y.stale` | 取得した時点で、最新の値が7日（暦日）より古いときだけ `true`（取りに行かない間は計算し直さない） |
| `real_10y.last_error` | 取得に失敗して前回の値を残したときだけ（前回の正しい値が無いときは `real_10y` は `error` だけ） |
| `fetched_at`・`attempts_for`・`attempts` | 取りに行った時刻、そのとき待っていた米国の日付（`us:YYYY-MM-DD`。決められないときは `jst:YYYY-MM-DD`）、その日付のために取りに行った回数 |
| `generation` | `status`（ok／warning／error）、`warnings`、`run_url` |
| `citations.us` | `出典：米財務省 Daily Treasury Par Real Yield Curve Rates（https://home.treasury.gov/policy-issues/financing-the-government/interest-rate-statistics）の10年（10 YR）` |
| `notes` | 定義の要約 |

- 値は小数第3位までを整数（0.001%＝1）で読んでから % に戻す（`rates/lib/parse.js` の `parseMilli`）。丸めは入らない。
- 取りに行ったときは `fetched_at`・`attempts` が変わるので、必ず書き換えてコミットする（比べるのは `as_of`・`run_url` を除いた内容だが、取得のたびに `fetched_at` が変わるため、実際に書き換えないのは取りに行かないときだけ。`--if-stale` で取りに行かないときは、書き込みの前に終わる）。コミットの数は、待っている米国の日付ごとに3回（上限の後は12時間ごとに1回。4節）＋手動の実行。ふつうの営業日は1回。
- 米財務省の実質金利のデータは、米国政府のデータカタログ（data.gov）の「Daily Treasury Real Yield Curve Rates」（公表者：米財務省 Office of Debt Management）で、ライセンスは CC0（パブリックドメイン。2026-12-07 に確認。https://catalog-old.data.gov/dataset/daily-treasury-real-yield-curve-rates）。

### 3-1. 読む側（記事を作るスレッド）の使い方

- 値は必ず日付（`real_10y.date`。米国の日付）と並べて使う。「最新」と言い切らない。
- 使ってよいかは、読む側で確かめる：記事の日付の前の米国の営業日の値か（`date` と比べる）、`attempts_for` の日付より古くないか、`last_error`・`error`・`stale` が無いか。1回目・2回目の取得で値がまだ出ていないときは、`generation.status` は `ok` のまま `date` が前の営業日になる（知らせは3回目に出る）。
- `rates/`・`risk/` と違い、鮮度を確かめて赤くするワークフロー（`--check-fresh`）は無い。ワークフロー自体が止まっても気づけるのは、読む側が日付を見たときだけ。古ければ ALFRED で手で確かめる（8節）。

## 4. 取りに行く条件（`--if-stale`）

- 待っている米国の日付の値があり、前回の取得も成功していれば、外部へ接続せずに終わる。
- 値がまだ無い、または前回の取得に失敗した（`error`・`last_error`）ときは取りに行く。ただし前回から60分はあけ、**待っている米国の日付ごとに3回まで**（`risk/` の米国債の値動きと同じ考え方。公表が遅れる日・失敗が続く日に、取り直しとコミットが1日中続かないように）。
- **上限の後も、前回の取得から12時間たつごとに1回だけ取り直す**（2026-12-07 の点検の指摘。例：土曜の朝に米財務省の障害で3回とも失敗しても、土曜の夜・日曜に取り直し、月曜の週初記事までに金曜の値が入る。12時間あけるので、夜中の起動で回数を使い切って朝の新しい値を取れなくなる心配〈`risk/SPEC.md` 10-1〉は無い）。
- 開くか前もって決まらない日（聖金曜など）は、その日の値を待って3回（＋12時間ごと）取りに行き、公表の時刻から24時間たつと前の営業日を待つ扱いに戻る（`risk/SPEC.md` 10-1 と同じ。そのため、前の営業日の分と合わせて、取得の回数が6回ほどになることがある）。
- 手動の実行（`--if-stale` なし）は必ず取りに行き、回数にも数える。
- 年初：米東部の1月で、今年の行をまだ一度も得ていない間だけ、今年のファイルの404・行の無い本文を「行はまだ無い」として前の年で続ける（ログに「財務省の<年>年のファイルはまだありません」）。それ以外の404・空は失敗（取得先がまた変わった等を見逃さないため。`risk/SPEC.md` 10-1 と同じ考え方）。新しい取得先が年初にどう返るかは、2027年1月まで確認できない。
- 米財務省の実質金利のファイルが何時に更新されるかは確認できていない（名目の金利は通常、米東部18:00までに出る。`rates/SPEC.md` 5-1）。3回の取得は、上流（Intraday Snapshot）の完了が約15分ごとに来るため、米東部18:30を過ぎてから約2時間で使い切る。それより後に出る場合は、12時間後の取り直し、または次の米国の営業日の分を取るとき（CSVは年ごとの全行）に入る。**最初の1〜2週間で `real_10y.last_modified` を見て、更新の時刻を確かめる**（遅いと分かったら、取りに行く時刻を見直す）。

## 5. 失敗したとき

- 次のときは取得の失敗：取得できない（408・425・429・5xx・タイムアウト・接続の失敗は、約2〜2.5秒あけて1回だけ再試行。1回の取得の打ち切りは20秒。それ以外の 4xx は再試行しない）、形式が想定と違う（2節）、値のある行が無い、最新の日付が米東部の今日より先（ファイルの誤り）、最新の日付が前回の正しい値の日付より古い（ファイルの欠け・取得先の変更の可能性。前回の値が米東部の今日より先なら比べずに置き換える）。
- 前回の正しい値があれば残して `real_10y.last_error`、無ければ `real_10y.error`（`status` は `error`）。`generation.warnings` に同じ文を入れ、Actions の注釈（`::warning`・`::error`。題は「10年の実質金利」）を出し、**その実行を赤くする**（終了コード1）。取り直しは4節の条件で行い、取れれば `last_error` は消える。
- 取得はできたが、待っている米国の日付の値が3回取りに行っても無いときは、`generation.warnings` に「待っている米国 <日付> の値が、3回取りに行っても入っていません」と入れる（`status` は `warning`。赤にはしない。公表の遅れ・休場の見込み違いのため）。その日付が開くか前もって決まらない日なら「休場だった可能性があります」と書き足す（休場なら、公表の時刻から24時間たつまで知らせが残る）。
- 1〜3月に前の年のファイルが取れないときは、今年の値があれば最新の値は出し、`generation.warnings` に「前の年のファイルを取得・解析できず、履歴は今年の◯日分だけです」と入れる（赤にはしない）。今年の値が無ければ失敗。
- 最新の値が7日より古いときは `stale: true` と警告（止めない）。

## 6. ワークフロー

| ファイル | 内容 |
|---|---|
| `.github/workflows/real-yield.yml`（US Real Yield 10Y） | 起動は3系統。(1) `schedule`：JST 月〜土 07:25・07:55・08:25・08:55・09:25・10:25（毎時0分・30分は混むので避けた）。(2) `workflow_run`：`Intraday Snapshot`・`Daily FX Data` の完了のたび（`rates.yml`・`risk.yml` と同じ。GitHub の schedule は遅れる・届かないことがあるため）。(3) `workflow_dispatch`（手動・外部cron。`if_stale` の既定はオフ＝必ず取得）。(1)(2) と `if_stale=true` の (3) は `--if-stale`。`concurrency: real-yield-data`（`cancel-in-progress: false`）。`checkout` は `ref: ${{ github.ref }}`。**書くのは `data/real-yield.json` だけ**（push が拒否されたら rebase して再試行、3回まで）。取得に失敗してもコミットのステップは動かす（`!cancelled()`） |
| `.github/workflows/real-yield-tests.yml` | `realyield/`・読み込む `rates/` の部品・`mtf/lib/ny-time.js`・`real-yield*.yml`・`intraday.yml`・`daily.yml` を変える PR と main への push で `node --test realyield/test/*.test.js`（外部へは接続しない）。PR のときだけ、参考として実データを取得して値を表示する（`live-check`。リポジトリには書かない。失敗しても PR は止めない。GitHub Actions から米財務省の実質金利のファイルに届くかの確認を兼ねる） |

- `workflow_run` は main にあるファイルでだけ効く（GitHub Docs）。PR の段階では起動を確かめられないので、マージ後に Actions → US Real Yield 10Y で、(a) 上流の完了の直後に起動している、(b) 「既に最新…スキップ」か「取得が必要」のログ、を確かめる。初回は `data/real-yield.json` が無いので、最初の起動で取りに行く。
- 上流の `name:` を変えると、エラーも出さずに起動しなくなるため、`realyield/test/workflows.test.js` で見張る（`real-yield-tests.yml` の対象に `intraday.yml`・`daily.yml` を入れてある）。

## 7. 試験

```
node --test realyield/test/*.test.js
```

- `realyield.test.js`（24件）：実データ（`fixtures/real-archive-2026-head.csv`。2026年のファイルの先頭5行）を読めて値が一致すること、名目の金利のファイルを取り違えると失敗すること、形式の確認（空・見出しだけ・空欄と N/A・日付・存在しない日付・重複・読めない値・範囲の外）、取得（最新と直近60日・今年のファイルだけで足りれば前の年を取らない・FRED を使わない・名目の金利のファイルを取らない）、`--if-stale`（最新なら接続しない、米東部18:30の境目、60分・3回の上限、3回目の知らせ、上限の後の12時間ごとの取り直し、翌日は数え直す、3回目で取れれば知らせない、最新の日付のまま失敗したときの取り直し）、失敗（前回の値を残す・`error` だけ・赤・取り直しで消える・503 の再試行は1回）、ファイルの誤り（米東部の今日より先・前回より古い・前回の値が未来なら手動の実行で置き換える）、最新の行の空欄、年初（前の年で60日をそろえる、`source_url` が前の年のファイル、1月で今年の行を得る前だけ404・空の本文を許す、それ以外の404・空は失敗、前の年が取れないときの扱い）、境界（±10%・7日）、古い値、待っている日付の暦（感謝祭・週末・聖金曜）と聖金曜の知らせの文、日本時間の日付で区切る経路の文、同じ内容なら書き換えない、`real-yield.json` 以外を書かないこと。
- `workflows.test.js`：`real-yield.yml` の `workflow_run` の上流名が `intraday.yml`・`daily.yml` の `name:` と一致すること、`types`・`branches`、schedule、取得の式（手動実行で `if_stale` オフのときだけ全取得。式の真理値表）、`git add` が `data/real-yield.json` だけ、`concurrency`・`ref`・`permissions`。YAML の文法・字下げは見ない。

## 8. 既知の限界

- XML を代わりにしていないため、CSV だけが取れない障害では値が止まる（前回の値に `last_error`、実行は赤）。表示だけの値なので、その間は ALFRED で手で確かめる。
- 実質金利のファイルの更新の時刻は確認できていない（4節。`last_modified` で確かめる）。
- 鮮度を確かめて赤くするワークフローは無い（3-1）。
- 試験で見ていないもの：push の再試行・rebase、`timeout-minutes`（YAML の動きそのもの）。
- 米財務省の取得先は予告なく変わりうる（2026-12-01 の作り替えで旧取得先が404になった。`rates/SPEC.md` 10節）。

## 9. 改訂履歴

| 版 | 日付 | 内容 |
|---|---|---|
| v1.0 | 2026-12-07 | 新設（swing-flow の記事を作るスレッドの依頼。2026-12-07 本人「進めて」）。独立の点検の指摘を反映：読み込む部品の列挙に `rates/config.js` を追加、ALFRED との照合の根拠（日付・版）を記録、上限の後の12時間ごとの取り直し、`last_modified` の記録、前の年のファイルが取れないときの扱い、開くか決まらない日の知らせの文、読む側の使い方（3-1）、文言の修正、試験の追加（realyield/ 全体で20→29件） |
