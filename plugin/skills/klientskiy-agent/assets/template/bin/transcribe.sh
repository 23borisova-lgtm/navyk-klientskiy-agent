#!/usr/bin/env bash
# Расшифровка голосового для каналов (TG_TRANSCRIBE_CMD, MAX_TRANSCRIBE_CMD, VK_TRANSCRIBE_CMD):
#   bash /opt/__SLUG__/bin/transcribe.sh <файл>      → текст в stdout, код 0
#   bash /opt/__SLUG__/bin/transcribe.sh --probe     → проверка SpeechKit для check.sh
#
# Порядок:
#   1) Yandex SpeechKit, если в /root/.claude/channels/__SLUG__-yandex/.env есть YC_API_KEY
#      (ключ сервисного аккаунта) и, по желанию, YC_FOLDER_ID — каталог этого аккаунта.
#      Синхронное распознавание: до 30 секунд и 1 МБ на запрос,
#      поэтому длинное режем на куски по 25 секунд и склеиваем текст.
#   2) иначе — локальный faster-whisper (bin/whisper_local.py в /opt/__SLUG__-whisper/venv).
# Пустой результат — код выхода ≠0: канал скажет агенту «расшифровать не удалось»,
# и агент попросит написать текстом. Ключ не печатается и не попадает в список процессов.
set -uo pipefail

SLUG="__SLUG__"
YENV="${TRANSCRIBE_YANDEX_ENV:-/root/.claude/channels/${SLUG}-yandex/.env}"
WHISPER_PY="${WHISPER_PY:-/opt/${SLUG}-whisper/venv/bin/python}"
HERE="$(cd "$(dirname "$0")" && pwd)"
STT_URL="${YC_STT_URL:-https://stt.api.cloud.yandex.net/speech/v1/stt:recognize}"
CHUNK_SEC="${TRANSCRIBE_CHUNK_SEC:-25}"
LANG_CODE="${TRANSCRIBE_LANG:-ru-RU}"
MAX_BYTES=1000000

TMPD="$(mktemp -d)"
trap 'rm -rf "$TMPD"' EXIT
chmod 700 "$TMPD"

say() { echo "transcribe: $*" >&2; }

# Значение из .env без source: файл не исполняется, кавычки снимаются.
env_get() {
  [ -r "$2" ] || return 0
  grep -E "^[[:space:]]*(export[[:space:]]+)?$1[[:space:]]*=" "$2" | tail -1 | cut -d= -f2- \
    | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'\$/\1/" | tr -d '\r'
}

YC_KEY="${YC_API_KEY:-$(env_get YC_API_KEY "$YENV")}"
YC_FOLDER="${YC_FOLDER_ID:-$(env_get YC_FOLDER_ID "$YENV")}"

# Один запрос к SpeechKit. Печатает распознанный текст; код возврата 0 только при HTTP 200.
# HTTP-код кладёт в $TMPD/code — его читает --probe.
stt_once() {
  local part="$1" code
  printf 'Authorization: Api-Key %s\n' "$YC_KEY" > "$TMPD/h"
  chmod 600 "$TMPD/h"
  code=$(curl -sS --max-time 60 -o "$TMPD/resp.json" -w '%{http_code}' \
    -H @"$TMPD/h" --data-binary @"$part" \
    "${STT_URL}?${YC_FOLDER:+folderId=${YC_FOLDER}&}lang=${LANG_CODE}&format=oggopus" 2>"$TMPD/curl.err") || code="${code:-000}"
  echo "$code" > "$TMPD/code"
  if [ "$code" != "200" ]; then
    say "SpeechKit ответил ${code}: $(head -c 200 "$TMPD/resp.json" 2>/dev/null)$(head -c 120 "$TMPD/curl.err" 2>/dev/null)"
    return 1
  fi
  python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get("result",""))' "$TMPD/resp.json"
}

# Готовит куски ogg opus 48 кГц моно в $TMPD/part_NNN.ogg.
prepare_parts() {
  local in="$1" dur codec fmt size long=0
  size=$(wc -c <"$in" | tr -d ' ')
  if command -v ffmpeg >/dev/null 2>&1 && command -v ffprobe >/dev/null 2>&1; then
    dur=$(ffprobe -v error -show_entries format=duration -of csv=p=0 "$in" 2>/dev/null | cut -d. -f1)
    codec=$(ffprobe -v error -select_streams a:0 -show_entries stream=codec_name -of csv=p=0 "$in" 2>/dev/null)
    fmt=$(ffprobe -v error -show_entries format=format_name -of csv=p=0 "$in" 2>/dev/null)
    [ "${dur:-0}" -ge 29 ] 2>/dev/null && long=1
    [ "$size" -gt "$MAX_BYTES" ] && long=1
    if [ "$long" = 1 ]; then
      ffmpeg -nostdin -v error -y -i "$in" -vn -ac 1 -ar 48000 -c:a libopus -b:a 32k \
        -f segment -segment_time "$CHUNK_SEC" -reset_timestamps 1 "$TMPD/part_%03d.ogg" || return 1
    elif [ "$codec" = "opus" ] && [ "${fmt%%,*}" = "ogg" ]; then
      cp "$in" "$TMPD/part_000.ogg"
    else
      ffmpeg -nostdin -v error -y -i "$in" -vn -ac 1 -ar 48000 -c:a libopus -b:a 32k "$TMPD/part_000.ogg" || return 1
    fi
  else
    # Без ffmpeg отправить можно только готовый короткий ogg (голосовые Telegram и ВК такие).
    case "$in" in
      *.ogg|*.oga|*.opus) [ "$size" -le "$MAX_BYTES" ] || { say "файл больше 1 МБ, а ffmpeg нет — резать нечем"; return 1; }
                          cp "$in" "$TMPD/part_000.ogg" ;;
      *) say "нет ffmpeg — перекодировать ${in##*.} в ogg нечем"; return 1 ;;
    esac
  fi
  ls "$TMPD"/part_*.ogg >/dev/null 2>&1
}

yandex() {
  [ -n "$YC_KEY" ] || return 1
  command -v curl >/dev/null 2>&1 || { say "нет curl"; return 1; }
  prepare_parts "$1" || return 1
  local text="" t p
  for p in "$TMPD"/part_*.ogg; do
    t=$(stt_once "$p") || return 1
    [ -n "$t" ] && text="${text:+$text }$t"
  done
  [ -n "$text" ] || { say "SpeechKit вернул пустой текст"; return 1; }
  printf '%s\n' "$text"
}

whisper() {
  [ -x "$WHISPER_PY" ] || { say "локального whisper нет (${WHISPER_PY})"; return 1; }
  "$WHISPER_PY" "$HERE/whisper_local.py" "$1"
}

# --probe: синтезируем секунду звука и спрашиваем SpeechKit. Печатает одну строку:
#   speechkit 200 | speechkit 401 | speechkit 403 | speechkit 000 | no-key | no-ffmpeg
if [ "${1:-}" = "--probe" ]; then
  [ -n "$YC_KEY" ] || { echo "no-key"; exit 0; }
  command -v ffmpeg >/dev/null 2>&1 || { echo "no-ffmpeg"; exit 0; }
  ffmpeg -nostdin -v error -y -f lavfi -i "sine=frequency=440:duration=1" -ac 1 -ar 48000 \
    -c:a libopus -b:a 32k "$TMPD/probe.ogg" || { echo "no-ffmpeg"; exit 0; }
  stt_once "$TMPD/probe.ogg" >/dev/null 2>&1
  echo "speechkit $(cat "$TMPD/code" 2>/dev/null || echo 000)"
  exit 0
fi

IN="${1:-}"
if [ -z "$IN" ] || [ ! -f "$IN" ]; then
  say "нет файла: ${IN:-<не передан>}"
  exit 2
fi

if out=$(yandex "$IN") && [ -n "$(printf '%s' "$out" | tr -d '[:space:]')" ]; then
  printf '%s\n' "$out"; exit 0
fi
if out=$(whisper "$IN") && [ -n "$(printf '%s' "$out" | tr -d '[:space:]')" ]; then
  printf '%s\n' "$out"; exit 0
fi
say "расшифровать не удалось: ни SpeechKit, ни локальный whisper не дали текста"
exit 1
