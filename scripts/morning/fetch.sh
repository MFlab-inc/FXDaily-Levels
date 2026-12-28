#!/usr/bin/env bash
# 朝の分析：自前データを1つのフォルダに集める
# 使い方: bash scripts/morning/fetch.sh <保存先フォルダ>（手順は ops/MORNING_BRIEF.md）
# 事前に FX-Options-Levels（非公開）をセッションに追加しておくこと（add_repo MFlab-inc/fx-options-levels）
set -u
OUT="${1:-/home/claude/morning/data}"
mkdir -p "$OUT"
FXD="https://raw.githubusercontent.com/MFlab-inc/FXDaily-Levels/main/data"
ok=0; ng=0
get() {  # $1=URL $2=保存名
  if curl -sS -f --retry 2 -o "$OUT/$2" "$1?t=$(date +%s)"; then ok=$((ok+1)); else echo "NG $2"; ng=$((ng+1)); fi
}
for f in intraday.json h1-bars.json latest.json mtf-feed.json risk.json rates.json economic-calendar.json daytrade-plan.json; do
  get "$FXD/$f" "$f"
done
get "$FXD/daytrade/log.csv" "log.csv"
for p in USDJPY EURUSD GBPUSD AUDUSD NZDUSD USDCAD USDCHF EURGBP EURJPY; do
  get "$FXD/mtf/ny-daily-$p.csv" "ny-daily-$p.csv"
done
get "https://raw.githubusercontent.com/MFlab-inc/CFTC-COT/main/data/cot-feed.json" "cot-feed.json"
# COT の公表予定表（文字だけ読む。実行はしない）。締め日が新しいかの判定に使う
get "https://raw.githubusercontent.com/MFlab-inc/CFTC-COT/main/scripts/release_schedule.py" "cot-release-schedule.txt"
if gh api repos/MFlab-inc/FX-Options-Levels/contents/data/levels.csv -H "Accept: application/vnd.github.raw" > "$OUT/levels.csv" 2>/dev/null && head -1 "$OUT/levels.csv" | grep -q '^symbol,date'; then
  ok=$((ok+1))
else
  echo "NG levels.csv（FX-Options-Levels をセッションに追加したか確認）"; rm -f "$OUT/levels.csv"; ng=$((ng+1))
fi
echo "取得 ok=$ok ng=$ng → $OUT"
