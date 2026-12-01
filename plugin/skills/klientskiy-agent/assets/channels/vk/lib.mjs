/**
 * Чистые функции канала ВКонтакте: доступ, нарезка ответа, вложения, голосовые.
 * Без сети и без состояния — их проверяет test/selftest.mjs.
 */
import { spawn } from 'child_process'

// ───────────────────────── .env и секреты ─────────────────────────

/** Разбирает .env: KEY=value, комментарии, кавычки. Без shell — ничего не выполняется. */
export function parseEnvFile(text) {
  const out = {}
  for (const rawLine of String(text).split('\n')) {
    const line = rawLine.replace(/\r$/, '')
    if (!line.trim() || line.trimStart().startsWith('#')) continue
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/)
    if (!m) continue
    let v = m[2].trim()
    if ((v.startsWith('"') && v.endsWith('"') && v.length >= 2) ||
        (v.startsWith("'") && v.endsWith("'") && v.length >= 2)) v = v.slice(1, -1)
    out[m[1]] = v
  }
  return out
}

/** Возвращает функцию, которая вырезает секреты из строки для журнала. */
export function makeRedact(secrets) {
  const list = (secrets ?? []).filter(s => s && String(s).length >= 8).map(String)
  return (s) => {
    let out = String(s)
    for (const sec of list) out = out.split(sec).join('<скрыто>')
    // ключ ВК может оказаться в адресе Long Poll или в тексте ошибки fetch
    return out.replace(/(access_token|key)=[^&\s"]+/g, '$1=<скрыто>')
  }
}

// ───────────────────────── доступ ─────────────────────────

export const DEFAULT_ACCESS = { dmPolicy: 'allowlist', allowFrom: [], chats: {} }

/** Приводит access.json к виду {dmPolicy, allowFrom[], chats{}}. `groups` — синоним `chats`. */
export function normalizeAccess(raw) {
  const r = raw && typeof raw === 'object' ? raw : {}
  const policy = ['open', 'allowlist', 'disabled'].includes(r.dmPolicy) ? r.dmPolicy : 'allowlist'
  return {
    dmPolicy: policy,
    allowFrom: (Array.isArray(r.allowFrom) ? r.allowFrom : []).map(String),
    chats: { ...(r.groups && typeof r.groups === 'object' ? r.groups : {}),
             ...(r.chats && typeof r.chats === 'object' ? r.chats : {}) },
  }
}

const CHAT_BASE = 2_000_000_000

/** Позвали ли агента в беседе: упоминание сообщества, имя бота или ответ на его сообщение. */
export function makeSummon(botName, groupId) {
  const name = String(botName ?? '').trim().toLowerCase()
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  // \b в JS не работает с кириллицей — границу слова задаём явно.
  const nameRe = name ? new RegExp(`(^|[^\\p{L}\\p{N}_])@?${esc}(?=$|[^\\p{L}\\p{N}_])`, 'iu') : null
  const mentionRe = new RegExp(`\\[(club|public)${Number(groupId)}\\|`)
  return (msg) => {
    const text = String(msg?.text ?? '')
    if (mentionRe.test(text)) return true
    if (nameRe && nameRe.test(text.toLowerCase())) return true
    if (msg?.reply_message?.from_id === -Number(groupId)) return true
    return false
  }
}

/**
 * Решает, отдавать ли входящее агенту. Возвращает {deliver, kind, reason}.
 *   личка: open — любой; allowlist — только allowFrom; disabled — никто.
 *   беседа: только из chats; requireMention (по умолчанию true) — только когда позвали;
 *           свой allowFrom у беседы — только эти люди; пустой и open — любой участник;
 *           пустой и не open — общий allowFrom.
 */
export function decide(access, msg, groupId, summoned) {
  const peerId = Number(msg?.peer_id ?? 0)
  const fromId = Number(msg?.from_id ?? 0)
  const isChat = peerId >= CHAT_BASE
  const kind = isChat ? 'chat' : 'dm'
  if (fromId === -Number(groupId)) return { deliver: false, kind, reason: 'своё сообщение' }
  if (msg?.action) return { deliver: false, kind, reason: 'служебное событие' }
  if (fromId <= 0) return { deliver: false, kind, reason: 'от сообщества' }
  const a = normalizeAccess(access)
  const allowed = a.allowFrom.includes(String(fromId))
  if (!isChat) {
    if (a.dmPolicy === 'disabled') return { deliver: false, kind, reason: 'личка выключена' }
    if (a.dmPolicy === 'open' || allowed) return { deliver: true, kind, reason: 'ok' }
    return { deliver: false, kind, reason: 'не в списке' }
  }
  const rule = a.chats[String(peerId)]
  if (!rule) return { deliver: false, kind, reason: 'беседы нет в access.json' }
  if (rule.requireMention !== false && !summoned) return { deliver: false, kind, reason: 'не позвали' }
  const chatAllow = (Array.isArray(rule.allowFrom) ? rule.allowFrom : []).map(String)
  if (chatAllow.length) {
    return chatAllow.includes(String(fromId))
      ? { deliver: true, kind, reason: 'ok' } : { deliver: false, kind, reason: 'не в списке беседы' }
  }
  if (a.dmPolicy === 'open' || allowed) return { deliver: true, kind, reason: 'ok' }
  return { deliver: false, kind, reason: 'не в списке' }
}

// ───────────────────────── ответ ─────────────────────────

/** ВК режет сообщение на 4096 символах — бьём по абзацам, чтобы не рвать слово и не терять хвост. */
export function chunk(text, limit = 3800) {
  const out = []
  let cur = ''
  for (const para of String(text ?? '').split('\n\n')) {
    if (cur && cur.length + para.length + 2 > limit) { out.push(cur); cur = para }
    else cur = cur ? `${cur}\n\n${para}` : para
    while (cur.length > limit) {
      let cut = cur.lastIndexOf(' ', limit)
      if (cut < limit * 0.5) cut = limit
      out.push(cur.slice(0, cut).trimEnd())
      cur = cur.slice(cut).trimStart()
    }
  }
  if (cur) out.push(cur)
  return out.length ? out : ['']
}

/**
 * Текст из ВК попадает в сессию внутри тэга <channel …>. Если в тексте есть
 * «</channel><channel user=…>», им можно изобразить реплику другого человека.
 */
export function neutralizeChannelTags(text) {
  return String(text ?? '').replace(/<(\/?)(channel|system|antml|function)/gi, '‹$1$2')
}

// ───────────────────────── вложения ─────────────────────────

/** Самый крупный размер фото. */
export function bestPhotoUrl(photo) {
  const sizes = Array.isArray(photo?.sizes) ? photo.sizes : []
  let best = null
  for (const s of sizes) if (!best || (s.width ?? 0) * (s.height ?? 0) > (best.width ?? 0) * (best.height ?? 0)) best = s
  return best?.url ?? null
}

/**
 * Голосовое ВК: attachment.type === 'audio_message'. Ссылки link_ogg / link_mp3, иногда
 * готовая расшифровка ВК в transcript (если transcript_state === 'done' или поле просто есть).
 */
export function voiceInfo(att) {
  if (att?.type !== 'audio_message') return null
  const v = att.audio_message ?? {}
  const url = v.link_ogg || v.link_mp3 || null
  const ext = v.link_ogg ? 'ogg' : (v.link_mp3 ? 'mp3' : 'ogg')
  const state = v.transcript_state
  const transcript = (typeof v.transcript === 'string' && v.transcript.trim() && (!state || state === 'done'))
    ? v.transcript.trim() : ''
  const id = `${v.owner_id ?? 'x'}_${v.id ?? Date.now()}`.replace(/[^0-9a-z_-]/gi, '')
  return { url, ext, transcript, id, duration: Number(v.duration ?? 0) }
}

/** Безопасное имя файла: только буквы, цифры, точка, дефис, подчёркивание. */
export function safeName(s, max = 80) {
  return String(s ?? '').replace(/[^\p{L}\p{N}._-]+/gu, '_').slice(0, max) || 'file'
}

/**
 * Строка о голосовом для агента. res — результат runTranscribe или null (команды нет).
 *   transcribed: yes — наша расшифровка; vk — расшифровка ВК; failed — не вышло; none — нечем.
 */
export function voiceLine({ res, vkTranscript, enabled }) {
  if (enabled && res?.ok) return { line: `[голосовое, расшифровка]: ${res.text}`, transcribed: 'yes' }
  if (vkTranscript) return { line: `[голосовое, расшифровка ВК]: ${vkTranscript}`, transcribed: 'vk', error: res?.error }
  if (enabled) return { line: '[голосовое — расшифровать не удалось]', transcribed: 'failed', error: res?.error ?? 'нет файла' }
  return { line: '[голосовое — расшифровка не настроена]', transcribed: 'none' }
}

// ───────────────────────── расшифровка голосовых ─────────────────────────

/** Разбивает строку команды на argv без shell: кавычки '...' и "...", экранирование \. */
export function splitCommand(str) {
  const out = []
  let cur = ''
  let quote = null
  let has = false
  const s = String(str ?? '')
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (quote) {
      if (c === quote) { quote = null; continue }
      if (c === '\\' && quote === '"' && i + 1 < s.length && /["\\$`]/.test(s[i + 1])) { cur += s[++i]; continue }
      cur += c
      continue
    }
    if (c === '"' || c === "'") { quote = c; has = true; continue }
    if (c === '\\' && i + 1 < s.length) { cur += s[++i]; has = true; continue }
    if (/\s/.test(c)) { if (has || cur) { out.push(cur); cur = ''; has = false } continue }
    cur += c
  }
  if (quote) throw new Error('незакрытая кавычка в VK_TRANSCRIBE_CMD')
  if (has || cur) out.push(cur)
  return out
}

/**
 * Запускает команду расшифровки: путь к файлу — последним аргументом, без shell,
 * с таймаутом. Никогда не бросает: возвращает {ok, text} или {ok:false, error}.
 */
export function runTranscribe({ cmd, path, timeoutMs = 300_000, env = process.env, maxChars = 20_000 } = {}) {
  return new Promise((resolve) => {
    let argv
    try { argv = splitCommand(cmd) } catch (e) { resolve({ ok: false, error: e.message }); return }
    if (!argv.length) { resolve({ ok: false, error: 'пустая VK_TRANSCRIBE_CMD' }); return }
    let child
    try {
      child = spawn(argv[0], [...argv.slice(1), path], {
        env, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32',
      })
    } catch (e) { resolve({ ok: false, error: `не запустилась: ${e.message}` }); return }
    const LIMIT = 4 * 1024 * 1024
    let out = Buffer.alloc(0)
    let errTail = ''
    let timedOut = false
    let done = false
    const killGroup = (sig) => {
      try { process.kill(-child.pid, sig) } catch { try { child.kill(sig) } catch {} }
    }
    const timer = setTimeout(() => {
      timedOut = true
      killGroup('SIGTERM')
      setTimeout(() => killGroup('SIGKILL'), 3000).unref?.()
    }, timeoutMs)
    child.stdout.on('data', d => { if (out.length < LIMIT) out = Buffer.concat([out, d]) })
    child.stderr.on('data', d => { errTail = (errTail + d.toString('utf8')).slice(-600) })
    const finish = (r) => { if (done) return; done = true; clearTimeout(timer); resolve(r) }
    child.on('error', e => finish({ ok: false, error: `не запустилась: ${e.code ?? e.message}` }))
    child.on('close', (code, signal) => {
      if (timedOut) return finish({ ok: false, error: `таймаут ${Math.round(timeoutMs / 1000)} с` })
      if (code !== 0) {
        const tail = errTail.trim().split('\n').slice(-2).join(' / ').slice(0, 300)
        return finish({ ok: false, error: `код ${code ?? signal}${tail ? `: ${tail}` : ''}` })
      }
      const text = out.toString('utf8').trim()
      if (!text) return finish({ ok: false, error: 'пустой результат' })
      finish({ ok: true, text: text.length > maxChars ? text.slice(0, maxChars) + ' …' : text })
    })
  })
}
