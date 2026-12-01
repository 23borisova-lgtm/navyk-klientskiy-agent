# Клиентский агент в мессенджерах

Навык Claude Code: собрать ИИ-агента, который **отвечает клиентам** в Telegram, MAX и
ВКонтакте — консультирует по базе знаний владельца, не выдумывает цен, доводит до следующего
шага, забирает телефон и передаёт горячего лида человеку.

Собран на опыте живой установки (октябрь 2026) и проверен на сервере: каналы, предохранители
и проверки — те же, что работают в бою.

## Установка

Как плагин (маркетплейс — этот репозиторий):
```
/plugin marketplace add 23borisova-lgtm/navyk-klientskiy-agent
/plugin install klientskiy-agent@klientskiy-agent
```
Или скопировать папку `plugin/skills/klientskiy-agent` в `~/.claude/skills/`.

Репозиторий приватный — командой выше поставит себе только владелец. Чтобы его ставили
ученицы, сделать репозиторий публичным:
```
gh repo edit 23borisova-lgtm/navyk-klientskiy-agent --visibility public
```

Дальше просто попросить Claude: «сделай бота для клиентов» — навык поведёт по шагам.

## Что внутри

```
plugin/skills/klientskiy-agent/
  SKILL.md                   порядок работы и что проверить до начала
  references/
    urok.md                  инструкция к уроку: до, на уроке, домашка, что пойдёт не так
    kanaly.md                Telegram, MAX, ВК: что нажимаем, токены, доступ, группы
    baza-znaniy.md           семь файлов и колонка «Называть»
    predohraniteli.md        семь предохранителей и зачем каждый
    crm.md                   заявка в CRM, Google-таблица за 10 минут, API любой системы
    golos.md                 голосовые: Yandex SpeechKit по шагам, запасной whisper
    podvohi.md               грабли, каждая из которых стоила дней
  scripts/new_agent.py       проект агента из шаблона одной командой
  assets/template/           персона, заготовки базы знаний, скрипты, служба, деплой,
                             bin/transcribe.sh — расшифровка голосовых
  assets/channels/           канал-плагины tg, max и vk с политикой open
  assets/sheets/             apps-script.gs — заявки в Google-таблицу
tools/build_template.py      пересобрать шаблон из рабочего агента
tools/test_template.py       проверки transcribe.sh и вебхука crm_lead.py без сети
```

## Почему каналы лежат внутри

В Claude Code нет готового канала, который пускает **незнакомцев**: у официального
telegram-плагина только `pairing`, `allowlist` и `disabled`, и клиент вместо ответа получает
код для владельца. Поэтому в навык вложены свои каналы `tg`, `max` и `vk` с политикой `open`.
Без них бот не примет ни одного сообщения.

## Быстрый старт

```bash
python3 plugin/skills/klientskiy-agent/scripts/new_agent.py \
  --slug lingva --biz "Лингва" --owner "Ирина" --city "Пенза" \
  --server root@1.2.3.4 --model sonnet
```

Дальше: заполнить `knowledge/`, завести бота, положить токен на сервер, `bash deploy.sh`,
прогнать двадцать четыре вопроса и живой диалог со второго телефона.

## Проверки

```bash
cd ~/Documents/navyk-klientskiy-agent || exit
python3 tools/test_template.py                       # transcribe.sh и вебхук, нужен ffmpeg
cd plugin/skills/klientskiy-agent/assets/channels/vk || exit
npm i --no-save && node test/selftest.mjs && node test/e2e-mock.mjs   # так же tg и max
```

## Что нового в 1.1

- Канал **ВКонтакте** (`vk`) с политикой `open`, голосовыми и тестами.
- **Голосовые** расшифровываются сами: `bin/transcribe.sh` — Yandex SpeechKit, запасной whisper.
- **Заявка в Google-таблицу** готовым Apps Script; секрет идёт и в теле запроса.

© 2026 ИП Волокитина (ИИмпульс).
