#!/usr/bin/env python3
"""Проверки скриптов шаблона без сети: bin/transcribe.sh и вебхук bin/crm_lead.py.

    cd ~/Documents/navyk-klientskiy-agent || exit
    python3 tools/test_template.py

Поднимает на 127.0.0.1 поддельный SpeechKit и поддельный вебхук (как Apps Script),
гоняет сценарии. Нужны ffmpeg и ffprobe (на маке: brew install ffmpeg) — без них
проверки нарезки пропускаются.
"""
import http.server
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
BIN = ROOT / "plugin/skills/klientskiy-agent/assets/template/bin"
KEY = "AQVN-fake-key-for-tests-0000000000"
FOLDER = "b1gfakefolder"
SECRET = "lead-secret-for-tests-123456"

stt_calls = []
hook_calls = []
stt_mode = {"code": 200, "text": "привет"}


class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def do_POST(self):
        body = self.rfile.read(int(self.headers.get("Content-Length") or 0))
        if self.path.startswith("/stt"):
            stt_calls.append({"path": self.path, "auth": self.headers.get("Authorization"), "body": body})
            code = stt_mode["code"]
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            if code == 200:
                self.wfile.write(json.dumps({"result": stt_mode["text"]}, ensure_ascii=False).encode())
            else:
                self.wfile.write(b'{"error_code":"UNAUTHORIZED","error_message":"bad key"}')
            return
        if self.path.startswith("/hook"):
            data = json.loads(body or b"{}")
            hook_calls.append({"headers": dict(self.headers), "json": data})
            ok = data.get("secret") == SECRET
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps({"ok": ok} if ok else {"ok": False, "error": "secret"}).encode())
            return
        self.send_response(404)
        self.end_headers()


srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
threading.Thread(target=srv.serve_forever, daemon=True).start()
BASE = f"http://127.0.0.1:{srv.server_address[1]}"

passed = failed = 0


def check(name, cond, detail=""):
    global passed, failed
    if cond:
        passed += 1
        print(f"  ok  {name}")
    else:
        failed += 1
        print(f"  FAIL {name} {detail}")


tmp = Path(tempfile.mkdtemp(prefix="tpl-test-"))
bindir = tmp / "bin"
bindir.mkdir()
for f in ("transcribe.sh", "whisper_local.py", "crm_lead.py"):
    text = (BIN / f).read_text(encoding="utf-8").replace("__SLUG__", "testslug")
    (bindir / f).write_text(text, encoding="utf-8")
    (bindir / f).chmod(0o755)

yenv = tmp / "yandex.env"
yenv.write_text(f'YC_API_KEY="{KEY}"\nYC_FOLDER_ID={FOLDER}\n')
fake_whisper = tmp / "fake-python"
fake_whisper.write_text("#!/bin/sh\necho 'текст от локального whisper'\n")
fake_whisper.chmod(0o755)

BASE_ENV = {
    "PATH": os.environ["PATH"], "HOME": os.environ.get("HOME", "/tmp"),
    "TRANSCRIBE_YANDEX_ENV": str(yenv),
    "YC_STT_URL": f"{BASE}/stt",
    "WHISPER_PY": str(tmp / "нет-такого-python"),
}


def tr(*args, env=None):
    e = dict(BASE_ENV, **(env or {}))
    return subprocess.run(["bash", str(bindir / "transcribe.sh"), *args], env=e,
                          capture_output=True, text=True, timeout=120)


have_ff = shutil.which("ffmpeg") and shutil.which("ffprobe")


def make_audio(path, seconds, codec_args):
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", f"sine=frequency=300:duration={seconds}",
                    *codec_args, str(path)], check=True)


print("transcribe.sh")
if have_ff:
    short = tmp / "short.ogg"
    make_audio(short, 5, ["-ac", "1", "-ar", "48000", "-c:a", "libopus", "-b:a", "32k"])
    stt_calls.clear()
    r = tr(str(short))
    check("короткий ogg → один запрос, текст в stdout, код 0", r.returncode == 0 and r.stdout.strip() == "привет"
          and len(stt_calls) == 1, r.stderr)
    c = stt_calls[0] if stt_calls else {}
    check("ключ уходит заголовком Api-Key, folderId/lang/format в адресе",
          c.get("auth") == f"Api-Key {KEY}" and f"folderId={FOLDER}" in c.get("path", "")
          and "lang=ru-RU" in c.get("path", "") and "format=oggopus" in c.get("path", ""), str(c.get("path")))
    check("в stdout и stderr ключа нет", KEY not in r.stdout + r.stderr)

    wav = tmp / "voice.wav"
    make_audio(wav, 4, ["-ac", "1"])
    stt_calls.clear()
    r = tr(str(wav))
    check("wav перекодирован в ogg opus", r.returncode == 0 and stt_calls and stt_calls[0]["body"][:4] == b"OggS", r.stderr)

    long = tmp / "long.m4a"
    make_audio(long, 62, ["-c:a", "aac"])
    stt_calls.clear()
    stt_mode["text"] = "кусок"
    r = tr(str(long))
    check(f"62 секунды → 3 куска по ≤25 с, текст склеен ({len(stt_calls)} запросов)",
          r.returncode == 0 and len(stt_calls) == 3 and r.stdout.strip() == "кусок кусок кусок"
          and all(len(c["body"]) < 1_000_000 and c["body"][:4] == b"OggS" for c in stt_calls), r.stderr)
    stt_mode["text"] = "привет"

    stt_mode["text"] = ""
    r = tr(str(short))
    check("SpeechKit вернул пусто и whisper нет → код ≠0, stdout пуст", r.returncode != 0 and not r.stdout.strip())
    r = tr(str(short), env={"WHISPER_PY": str(fake_whisper)})
    check("SpeechKit пусто → запасной whisper", r.returncode == 0 and "локального whisper" in r.stdout, r.stderr)
    stt_mode["text"] = "привет"

    stt_mode["code"] = 401
    r = tr(str(short))
    check("401 → код ≠0 и понятная причина в stderr", r.returncode != 0 and "401" in r.stderr and KEY not in r.stderr)
    r = tr("--probe")
    check("--probe при плохом ключе → speechkit 401", r.stdout.strip() == "speechkit 401", r.stdout + r.stderr)
    stt_mode["code"] = 200
    r = tr("--probe")
    check("--probe при живом ключе → speechkit 200", r.stdout.strip() == "speechkit 200", r.stdout + r.stderr)
else:
    print("  —  ffmpeg/ffprobe нет: проверки нарезки пропущены")

r = tr("--probe", env={"TRANSCRIBE_YANDEX_ENV": str(tmp / "нет.env")})
check("--probe без ключа → no-key", r.stdout.strip() == "no-key")
r = tr(str(tmp / "нет-файла.ogg"))
check("нет файла → код 2", r.returncode == 2)
r = tr(str(yenv), env={"TRANSCRIBE_YANDEX_ENV": str(tmp / "нет.env"), "WHISPER_PY": str(fake_whisper)})
check("ключа нет → сразу локальный whisper", r.returncode == 0 and "локального whisper" in r.stdout, r.stderr)

print("crm_lead.py, CRM_KIND=webhook")
crm_env = tmp / "crm.env"
crm_env.write_text(f"CRM_KIND=webhook\nCRM_WEBHOOK_URL={BASE}/hook\nCRM_WEBHOOK_SECRET={SECRET}\n")
E = {"PATH": os.environ["PATH"], "CRM_ENV": str(crm_env), "CRM_STATE": str(tmp / "sent.json"),
     "CRM_LOG": str(tmp / "crm.log")}


def lead(*args):
    return subprocess.run([sys.executable, str(bindir / "crm_lead.py"), *args], env=E,
                          capture_output=True, text=True, timeout=60)


r = lead("--name", "Проверка", "--phone", "8 900 000-00-01", "--what", "пробное", "--channel", "vk", "--source", "storis")
h = hook_calls[-1] if hook_calls else {}
check("вебхук принял, лид создан", r.returncode == 0 and "лид создан" in r.stdout, r.stdout + r.stderr)
check("секрет и в теле (для Apps Script), и в заголовке X-Lead-Secret",
      h.get("json", {}).get("secret") == SECRET and h.get("headers", {}).get("X-Lead-Secret") == SECRET)
check("телефон нормализован 8→7", h.get("json", {}).get("phone") == "79000000001")
check("секрета нет ни в выводе, ни в журнале", SECRET not in r.stdout + (tmp / "crm.log").read_text())
r = lead("--name", "Проверка", "--phone", "+7 900 000 00 01")
check("повтор телефона — дубль не создаётся", r.returncode == 0 and "уже заведён" in r.stdout and len(hook_calls) == 1)
r = lead("--name", "Проверка", "--phone", "+79000000002", "--dry-run")
check("--dry-run секрет не показывает", r.returncode == 0 and SECRET not in r.stdout)

crm_env.write_text(f"CRM_KIND=webhook\nCRM_WEBHOOK_URL={BASE}/hook\nCRM_WEBHOOK_SECRET=не-тот\n")
r = lead("--name", "Чужой", "--phone", "+79000000003")
check("Apps Script ответил ok:false (не тот секрет) → «лид НЕ создан», код 1",
      r.returncode == 1 and "НЕ создан" in r.stdout, r.stdout)

srv.shutdown()
shutil.rmtree(tmp, ignore_errors=True)
print(f"\n{passed} ok, {failed} fail")
sys.exit(1 if failed else 0)
