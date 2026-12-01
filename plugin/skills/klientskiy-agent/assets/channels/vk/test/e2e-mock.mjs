#!/usr/bin/env node
/**
 * Сквозная проверка server.mjs без настоящего ВКонтакте. Поднимает на 127.0.0.1
 * поддельный VK API и Long Poll, запускает канал как MCP-сервер (так же, как Claude Code)
 * и гоняет сценарии: незнакомец в личке при dmPolicy=open, метка ref, длинный ответ,
 * голосовое с расшифровкой своей командой, голосовое с расшифровкой ВК, когда команда упала,
 * фото, беседа, allowlist. Ключ фиктивный, наружу запросов нет.
 *
 * Нужны зависимости плагина (bun install или npm i в папке vk/):
 *   node test/e2e-mock.mjs
 */
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync, chmodSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url)))
const SERVER = join(PLUGIN, 'server.mjs')
const RUNTIME = process.env.VK_E2E_RUNTIME || process.execPath
const TOKEN = 'vk1.a.e2e-fake-token-not-real-0123456789'
const GROUP = 4242
const TMP = mkdtempSync(join(tmpdir(), 'vk-e2e-'))
const STATE = join(TMP, 'state')
mkdirSync(STATE, { recursive: true })
const sleep = (ms) => new Promise(r => setTimeout(r, ms))

let passed = 0
const step = (name) => { passed++; console.log(`  ok  ${name}`) }

// ───────────────────────── поддельный ВК ─────────────────────────

const calls = []
let queue = []
let waiters = []
let ts = 1
let mid = 100
const push = (msgs) => {
  queue.push(...msgs.map(m => ({ type: 'message_new', object: { message: m } })))
  for (const w of waiters.splice(0)) w()
}
const message = (over = {}) => ({
  id: ++mid, date: Math.floor(Date.now() / 1000), peer_id: 555, from_id: 555, text: '', attachments: [], ...over,
})

let BASE = ''
const srv = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x')
  const chunks = []
  for await (const c of req) chunks.push(c)
  const body = Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString()))
  const json = (obj) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)) }

  if (url.pathname === '/lp') {
    calls.push({ method: 'a_check', key: url.searchParams.get('key') })
    if (!queue.length) await new Promise(r => { waiters.push(r); setTimeout(r, 400) })
    return json({ ts: String(++ts), updates: queue.splice(0) })
  }
  if (url.pathname.startsWith('/files/')) {
    calls.push({ method: 'download', path: url.pathname })
    res.writeHead(200, { 'content-type': 'application/octet-stream' })
    res.end(Buffer.from('OggS-поддельный-файл'))
    return
  }
  const m = url.pathname.match(/^\/method\/([\w.]+)$/)
  if (!m) { res.writeHead(404); res.end('{}'); return }
  const method = m[1]
  calls.push({ method, body })
  if (body.access_token !== TOKEN) return json({ error: { error_code: 5, error_msg: 'User authorization failed' } })
  if (method === 'groups.getLongPollServer') return json({ response: { server: `${BASE}/lp`, key: 'lpkey', ts: String(ts) } })
  if (method === 'users.get') return json({ response: [{ id: Number(body.user_ids), first_name: 'Марина', last_name: 'Тестова' }] })
  if (method === 'messages.send') return json({ response: ++mid })
  if (method === 'messages.setActivity') return json({ response: 1 })
  return json({ error: { error_code: 3, error_msg: `поддельный API не знает ${method}` } })
})
await new Promise(r => srv.listen(0, '127.0.0.1', r))
BASE = `http://127.0.0.1:${srv.address().port}`

// расшифровка: печатает текст, а на файл с «fail» в имени падает — как настоящая команда без ключа
const FAKE_STT = join(TMP, 'stt.mjs')
writeFileSync(FAKE_STT, `
const f = process.argv.at(-1)
if (f.includes('7_2')) { console.error('нет ключа'); process.exit(1) }
console.log('хочу записать ребёнка на пробное')
`)

writeFileSync(join(STATE, 'access.json'), JSON.stringify({ dmPolicy: 'open', allowFrom: [], chats: {} }, null, 2))
writeFileSync(join(STATE, '.env'), `VK_TOKEN=${TOKEN}\nVK_GROUP_ID=${GROUP}\nVK_BOT_NAME=Помощник\n`)
chmodSync(join(STATE, '.env'), 0o600)

const ENV = {
  PATH: process.env.PATH, HOME: process.env.HOME,
  VK_STATE_DIR: STATE,
  VK_API_BASE: BASE,
  VK_LP_WAIT: '1',
  VK_TRANSCRIBE_CMD: `"${process.execPath}" "${FAKE_STT}"`,
  VK_TRANSCRIBE_NOTICE_AFTER_SEC: '0',
}

const transport = new StdioClientTransport({ command: RUNTIME, args: [SERVER], env: ENV, cwd: PLUGIN, stderr: 'pipe' })
const client = new Client({ name: 'e2e', version: '0' }, { capabilities: {} })
const notes = []
client.fallbackNotificationHandler = async (n) => {
  if (n.method === 'notifications/claude/channel') notes.push(n.params)
}

let stderr = ''
async function until(fn, ms = 15000, what = 'условие') {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) { const v = await fn(); if (v) return v; await sleep(100) }
  throw new Error(`не дождался: ${what}\n--- stderr канала ---\n${stderr.split(TOKEN).join('<TOKEN!>')}`)
}
const call = (name, args) => client.callTool({ name, arguments: args })
const textOf = (r) => r.content?.map(c => c.text).join('\n') ?? ''
const sent = (peer) => calls.filter(c => c.method === 'messages.send' && String(c.body?.peer_id) === String(peer))

try {
  await client.connect(transport)
  transport.stderr?.on('data', d => { stderr += d.toString() })

  const tools = (await client.listTools()).tools.map(t => t.name).sort()
  assert.deepEqual(tools, ['reply', 'typing'])
  step('MCP поднялся, инструменты: ' + tools.join(', '))

  await until(() => calls.some(c => c.method === 'a_check'), 10000, 'Long Poll')
  assert.equal(readFileSync(join(STATE, 'bot.pid'), 'utf8').trim().length > 0, true)
  step('канал получил Long Poll сервер и занял bot.pid')

  // ── незнакомец при open, метка ref ──
  push([message({ text: 'Здравствуйте! Сколько стоит пробное?', ref: 'storis_01_12' })])
  const n1 = await until(() => notes.find(n => n.content.includes('Сколько стоит')), 15000, 'входящее от незнакомца')
  assert.equal(n1.meta.kind, 'dm')
  assert.equal(n1.meta.peer_id, '555')
  assert.equal(n1.meta.user, 'Марина Тестова')
  assert.equal(n1.meta.start_payload, 'storis_01_12')
  step('незнакомец при dmPolicy=open дошёл до агента, метка ref → start_payload')

  // ── длинный ответ ──
  const long = 'Основная работа — не код, а база знаний. '.repeat(200)
  const r1 = await call('reply', { peer_id: '555', text: long })
  assert.match(textOf(r1), /отправлено/)
  const parts = sent(555)
  assert.ok(parts.length >= 2, `длинный ответ должен уйти частями, ушло ${parts.length}`)
  assert.ok(parts.every(p => p.body.message.length <= 4096))
  assert.ok(parts.every(p => p.body.random_id), 'random_id обязателен — без него ВК отклонит отправку')
  step(`агент ответил, длинный текст ушёл ${parts.length} частями`)

  // ── голосовое: своя расшифровка ──
  push([message({ attachments: [{ type: 'audio_message', audio_message: {
    id: 1, owner_id: 7, duration: 5, link_ogg: `${BASE}/files/v1.ogg`, link_mp3: `${BASE}/files/v1.mp3` } }] })])
  const n2 = await until(() => notes.find(n => n.meta.transcribed === 'yes'), 15000, 'расшифровка голосового')
  assert.match(n2.content, /\[голосовое, расшифровка\]: хочу записать ребёнка/)
  assert.ok(existsSync(n2.meta.audio_path), 'файл голосового лежит в inbox')
  assert.ok(calls.some(c => c.method === 'download' && c.path === '/files/v1.ogg'), 'качаем ogg, а не mp3')
  step('голосовое скачано (ogg) и расшифровано своей командой')
  await until(() => sent(555).some(c => c.body.message === 'Слушаю голосовое…'), 5000, '«Слушаю голосовое…»')
  assert.equal(n2.meta.notice_sent, 'yes')
  step('человеку ушло «Слушаю голосовое…», агенту — notice_sent=yes')

  // ── голосовое: команда упала, есть расшифровка ВК ──
  push([message({ attachments: [{ type: 'audio_message', audio_message: {
    id: 2, owner_id: 7, duration: 3, link_ogg: `${BASE}/files/v2.ogg`, transcript: 'а в субботу можно', transcript_state: 'done' } }] })])
  const n3 = await until(() => notes.find(n => n.meta.transcribed === 'vk'), 15000, 'запасная расшифровка ВК')
  assert.match(n3.content, /расшифровка ВК\]: а в субботу можно/)
  assert.match(n3.meta.transcribe_error, /нет ключа/)
  step('команда расшифровки упала — агент получил расшифровку ВК')

  // ── голосовое без файла и без расшифровки ──
  push([message({ attachments: [{ type: 'audio_message', audio_message: { id: 3, owner_id: 7 } }] })])
  const n4 = await until(() => notes.find(n => n.content.includes('расшифровать не удалось') || n.content.includes('не настроена')), 15000, 'голосовое без файла')
  assert.ok(['failed', 'none'].includes(n4.meta.transcribed))
  step('голосовое без файла — агенту честная пометка, а не пустота')

  // ── фото ──
  push([message({ text: 'вот наш прайс', attachments: [{ type: 'photo', photo: { id: 9, owner_id: 555, sizes: [
    { width: 100, height: 100, url: `${BASE}/files/small.jpg` }, { width: 900, height: 700, url: `${BASE}/files/big.jpg` }] } }] })])
  const n5 = await until(() => notes.find(n => n.meta.image_path), 15000, 'фото')
  assert.match(n5.meta.image_path, /inbox/)
  assert.ok(calls.some(c => c.path === '/files/big.jpg'))
  step('фото скачано в самом крупном размере, путь передан агенту')

  // ── беседа ──
  push([message({ peer_id: 2_000_000_003, from_id: 222, text: 'а вы работаете летом?' })])
  await sleep(1500)
  assert.equal(notes.some(n => n.content.includes('летом')), false)
  step('беседа, которой нет в access.json — бот молчит')

  writeFileSync(join(STATE, 'access.json'), JSON.stringify({
    dmPolicy: 'open', allowFrom: [], chats: { '2000000003': { requireMention: true } } }, null, 2))
  push([message({ peer_id: 2_000_000_003, from_id: 222, text: 'а осенью есть набор?' })])
  await sleep(1500)
  assert.equal(notes.some(n => n.content.includes('осенью')), false)
  push([message({ peer_id: 2_000_000_003, from_id: 222, text: 'Помощник, а зимой есть набор?' })])
  const n6 = await until(() => notes.find(n => n.content.includes('зимой')), 15000, 'обращение в беседе')
  assert.equal(n6.meta.kind, 'chat')
  step('беседа с requireMention: без обращения молчит, по имени — отвечает')

  // ── allowlist: незнакомца не пускаем ──
  writeFileSync(join(STATE, 'access.json'), JSON.stringify({ dmPolicy: 'allowlist', allowFrom: ['1'], chats: {} }, null, 2))
  push([message({ peer_id: 333, from_id: 333, text: 'пустите меня' })])
  await sleep(1500)
  assert.equal(notes.some(n => n.content.includes('пустите')), false)
  step('при allowlist незнакомец не доходит — поэтому клиентскому боту нужен open')

  // ── токен не утёк ──
  assert.equal(stderr.includes(TOKEN), false, 'токен в журнале канала')
  assert.equal(notes.some(n => JSON.stringify(n).includes(TOKEN)), false, 'токен в сессии')
  step('токена нет ни в журнале канала, ни в сессии')

  console.log(`\n${passed} ok`)
} catch (e) {
  console.error(`\nFAIL: ${e.message}`)
  process.exitCode = 1
} finally {
  try { await client.close() } catch {}
  srv.close()
  await sleep(300)
  rmSync(TMP, { recursive: true, force: true })
}
process.exit(process.exitCode ?? 0)
