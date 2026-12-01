#!/usr/bin/env python3
"""Запасная расшифровка голосового на самом сервере: faster-whisper, модель small, int8, CPU.

    /opt/__SLUG__-whisper/venv/bin/python /opt/__SLUG__/bin/whisper_local.py <файл>

Печатает текст в stdout. Пусто — код выхода 1. Вызывается из bin/transcribe.sh,
когда SpeechKit не настроен или не ответил.

Ставится install-server.sh по вопросу (или флагом --whisper): venv в /opt/__SLUG__-whisper,
а не в /opt/__SLUG__ — иначе deploy.sh (rsync --delete) снесёт его при каждом выкате.
Модель (~500 МБ) скачивается при первом запуске в кэш HuggingFace.
Нужно ~1 ГБ свободной памяти; на сервере с 1 ГБ лучше обойтись SpeechKit.

Настройки окружением: WHISPER_MODEL (small), WHISPER_LANG (ru), WHISPER_THREADS (0 — авто),
WHISPER_MODEL_DIR (куда класть модель).
"""
import os
import sys


def main():
    if len(sys.argv) < 2 or not os.path.isfile(sys.argv[1]):
        print("whisper_local: нет файла", file=sys.stderr)
        sys.exit(2)
    try:
        from faster_whisper import WhisperModel
    except ImportError:
        print("whisper_local: не установлен faster-whisper — install-server.sh --whisper", file=sys.stderr)
        sys.exit(3)
    model = WhisperModel(
        os.environ.get("WHISPER_MODEL", "small"),
        device="cpu",
        compute_type="int8",
        cpu_threads=int(os.environ.get("WHISPER_THREADS", "0") or 0),
        download_root=os.environ.get("WHISPER_MODEL_DIR") or None,
    )
    segments, _info = model.transcribe(
        sys.argv[1],
        language=os.environ.get("WHISPER_LANG", "ru"),
        vad_filter=True,
        beam_size=1,
    )
    text = " ".join(s.text.strip() for s in segments).strip()
    if not text:
        print("whisper_local: пустой результат", file=sys.stderr)
        sys.exit(1)
    print(text)


if __name__ == "__main__":
    main()
