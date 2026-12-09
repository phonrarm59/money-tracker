// LINE slip bot for the "งบรายเดือน" app. Runs as a Cloudflare Worker.
//
// Two ways in: an iPhone Shortcut posts the image to POST /upload, or
// you send a slip image to your LINE Official Account -> LINE calls POST /webhook ->
// this worker downloads the image, has a free Workers AI vision model read it, keeps the result in KV and replies
// in LINE. The app then calls GET /slips to pull new slips and POST /ack to delete them here.
// Text works too: a bank's money-in/out notification (e.g. from SCB Connect or Krungthai Connext in LINE)
// forwarded or pasted to the bot, or posted as text/plain to /upload, is read the same way and marked in/out.
// The app also keeps a backup of all its data here (POST /backup, GET /backup, GET /backups), in the same KV.
//
// Settings (Cloudflare dashboard -> Worker -> Settings -> Variables and Secrets):
//   LINE_CHANNEL_SECRET        secret  from LINE Developers -> channel -> Basic settings
//   LINE_CHANNEL_ACCESS_TOKEN  secret  from LINE Developers -> channel -> Messaging API
//   SYNC_KEY                   secret  any long random text; type the same text into the app
//   OWNER_USER_ID              text    your LINE user id; send "id" to the bot to get it
// Bindings: KV namespace bound as SLIPS, Workers AI bound as AI.
//
// Workers AI is free up to 10,000 neurons a day (resets 00:00 UTC, i.e. 07:00 in Thailand).
// When the day's allowance runs out the bot says so; slips sent then need to be sent again later.

const MODEL = '@cf/google/gemma-4-26b-a4b-it';
const SLIP_TTL = 60 * 24 * 3600; // slips the app has not pulled are deleted after 60 days
const REF_TTL = 180 * 24 * 3600; // remember references this long to catch slips sent twice
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type',
  'Access-Control-Max-Age': '86400',
};

const SYSTEM_PROMPT = `You read Thai bank transfer and payment slips (K PLUS, SCB EASY, Krungthai NEXT, Bangkok Bank, Krungsri, PromptPay, TrueMoney and similar) for a personal budgeting app. The app records each slip and decides whether its owner sent or received the money by comparing names, so copy names exactly as they are printed.

- is_slip: true only for a completed transfer or payment receipt. For any other image set it to false, amount to 0 and every text field to "".
- amount: the amount transferred, in baht, as a number. Do not include fees.
- datetime: the transaction date and time as YYYY-MM-DDTHH:MM in Thai local time. Slips usually print Buddhist-era years (2569, or a short 69); convert them to the Gregorian year by subtracting 543. Use "" if the slip shows no date.
- sender_name, receiver_name: exactly as printed, keeping titles and partial masking such as "นาย สมชาย ใ" or "MR. SOMCHAI J". When paying a shop or a bill, receiver_name is the merchant or biller name.
- bank: the bank or app that issued the slip.
- ref: the transaction reference number, or "" if there is none.
- memo: the note written by the payer, or "" if there is none.

Reply with one JSON object with exactly these keys: is_slip, amount, datetime, sender_name, receiver_name, bank, ref, memo. No other text.`;

// For forwarded bank notifications (text). The amount must never be the balance.
const NOTICE_PROMPT = `You read Thai bank account notifications for a personal budgeting app: messages from bank LINE accounts (SCB Connect, Krungthai Connext, K PLUS, Bangkok Bank and similar) and bank SMS alerts, forwarded by the account owner. Decide whether the message reports money moving into or out of the owner's account.

- is_notice: true only when the message reports a completed incoming or outgoing transfer, payment, deposit or withdrawal on the owner's account. For anything else (promotions, OTP codes, balance checks, chat) set it to false, amount to 0 and every text field to "".
- direction: "in" when money came into the owner's account (เงินเข้า, รับโอน, โอนเข้า, ฝาก, received). "out" when money left it (เงินออก, โอนออก, จ่าย, ชำระ, ถอน, paid, withdrawal). "" when unclear.
- amount: the amount of this transaction, in baht, as a number. Never the balance: ignore amounts labelled คงเหลือ, ยอดคงเหลือ, ยอดเงินที่ใช้ได้, available balance or balance.
- datetime: the transaction date and time as YYYY-MM-DDTHH:MM in Thai local time. Convert Buddhist-era years (2569, or a short 69) to Gregorian by subtracting 543. Use "" if no date is shown.
- counterparty: the name of the other person, shop or account if shown, exactly as printed; otherwise "".
- bank: the bank, from the message or its sender.
- ref: the transaction reference number, or "" if there is none.
- memo: a note attached to the transaction, or "".

Reply with one JSON object with exactly these keys: is_notice, direction, amount, datetime, counterparty, bank, ref, memo. No other text.`;

const NOTICE_SCHEMA = {
  type: 'object',
  properties: {
    is_notice: { type: 'boolean' },
    direction: { type: 'string', enum: ['in', 'out', ''] },
    amount: { type: 'number' },
    datetime: { type: 'string' },
    counterparty: { type: 'string' },
    bank: { type: 'string' },
    ref: { type: 'string' },
    memo: { type: 'string' },
  },
  required: ['is_notice', 'direction', 'amount', 'datetime', 'counterparty', 'bank', 'ref', 'memo'],
  additionalProperties: false,
};

const MAX_NOTICE_CHARS = 2000;
const HELP_TEXT = 'ส่งรูปสลิปโอนเงิน หรือส่งต่อข้อความแจ้งเตือนเงินเข้า-ออกจากธนาคารมาได้เลย บอทจะอ่านยอดแล้วส่งเข้าแอปให้';

const SLIP_SCHEMA = {
  type: 'object',
  properties: {
    is_slip: { type: 'boolean' },
    amount: { type: 'number' },
    datetime: { type: 'string' },
    sender_name: { type: 'string' },
    receiver_name: { type: 'string' },
    bank: { type: 'string' },
    ref: { type: 'string' },
    memo: { type: 'string' },
  },
  required: ['is_slip', 'amount', 'datetime', 'sender_name', 'receiver_name', 'bank', 'ref', 'memo'],
  additionalProperties: false,
};

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    try {
      if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
      // LINE posts to /webhook; "/" also works in case the Webhook URL was entered without /webhook
      if ((url.pathname === '/webhook' || url.pathname === '/') && request.method === 'POST') return await webhook(request, env, ctx);
      if (url.pathname === '/slips' && request.method === 'GET') return await listSlips(request, env);
      if (url.pathname === '/ack' && request.method === 'POST') return await ackSlips(request, env);
      if (url.pathname === '/upload' && request.method === 'POST') return await upload(request, env);
      if (url.pathname === '/backup' && request.method === 'POST') return await saveBackup(request, env, url);
      if (url.pathname === '/backup' && request.method === 'GET') return await getBackup(request, env, url);
      if (url.pathname === '/backups' && request.method === 'GET') return await listBackups(request, env);
      if (url.pathname === '/') return new Response('slip bot ok');
      return text('not found', 404);
    } catch (err) {
      console.error(err);
      return json({ error: 'server error' }, 500);
    }
  },
};

// ---------- LINE webhook ----------

async function webhook(request, env, ctx) {
  const body = await request.text();
  if (!(await validLineSignature(body, request.headers.get('x-line-signature'), env.LINE_CHANNEL_SECRET))) {
    return new Response('bad signature', { status: 401 });
  }
  const events = JSON.parse(body).events || [];
  // Answer LINE right away; reading a slip takes several seconds.
  ctx.waitUntil(Promise.all(events.map(ev => handleEvent(ev, env).catch(err => console.error('event failed', err)))));
  return new Response('ok');
}

async function handleEvent(ev, env) {
  if (ev.type !== 'message' || !ev.source || ev.source.type !== 'user') return;
  const userId = ev.source.userId;
  const msg = ev.message;

  if (msg.type === 'text' && msg.text.trim().toLowerCase() === 'id') {
    return reply(env, ev.replyToken, `LINE user id ของคุณคือ\n${userId}\n\nใส่ค่านี้ในตัวแปร OWNER_USER_ID ของ Cloudflare Worker`);
  }
  if (!env.OWNER_USER_ID) {
    return reply(env, ev.replyToken, 'บอทยังไม่ได้ตั้งเจ้าของ พิมพ์ id เพื่อดู user id ของคุณ');
  }
  if (userId !== env.OWNER_USER_ID) return; // only the owner's slips are read (the free allowance is shared)

  if (msg.type === 'text') {
    if (await env.SLIPS.get(`slip:${msg.id}`)) return; // LINE redelivered an event we already handled
    let result;
    try {
      result = await processNotice(env, msg.text, msg.id, ev.timestamp || Date.now(), () => showLoading(env, userId));
    } catch (err) {
      console.error('LINE text failed', err);
      result = { text: 'อ่านข้อความไม่สำเร็จ ลองส่งใหม่อีกครั้ง' };
    }
    return reply(env, ev.replyToken, result.text);
  }
  if (msg.type !== 'image') return reply(env, ev.replyToken, HELP_TEXT);
  if (await env.SLIPS.get(`slip:${msg.id}`)) return; // LINE redelivered an event we already handled

  await showLoading(env, userId);
  let text;
  try {
    const { bytes, type } = await downloadImage(env, msg.id);
    text = (await processImage(env, bytes, type, msg.id, ev.timestamp || Date.now())).text;
  } catch (err) {
    console.error('LINE image failed', err);
    text = 'อ่านสลิปไม่สำเร็จ ลองส่งใหม่อีกครั้ง';
  }
  return reply(env, ev.replyToken, text);
}

// ---------- reading and storing a slip (shared by LINE and /upload) ----------

// Returns { status, text }; status is saved | duplicate | not_slip | too_big | quota | error.
async function processImage(env, bytes, type, id, receivedAt) {
  if (bytes.length > MAX_IMAGE_BYTES) return { status: 'too_big', text: 'รูปใหญ่เกินไป ลองส่งแบบไม่ใช่ภาพต้นฉบับ' };

  // The same picture sent again (e.g. a Shortcut re-sending today's photos) is not read twice.
  const hash = await sha256Hex(bytes);
  if (await env.SLIPS.get(`img:${hash}`)) return { status: 'duplicate', text: 'รูปนี้ส่งมาแล้ว' };

  let slip;
  try {
    slip = await readSlip(env, bytes, type);
  } catch (err) {
    console.error('read failed', err);
    if (isQuotaError(err)) return { status: 'quota', text: 'วันนี้ใช้โควตาอ่านสลิปฟรีหมดแล้ว ส่งสลิปนี้ใหม่หลัง 7 โมงเช้า' };
    return { status: 'error', text: 'อ่านสลิปไม่สำเร็จ ลองส่งใหม่อีกครั้ง' };
  }
  await env.SLIPS.put(`img:${hash}`, '1', { expirationTtl: REF_TTL });

  if (!slip.is_slip || !(slip.amount > 0)) {
    return { status: 'not_slip', text: 'รูปนี้ไม่น่าจะเป็นสลิปโอนเงิน จึงไม่ได้บันทึก' };
  }
  const ref = slip.ref.trim();
  if (ref && (await env.SLIPS.get(`ref:${ref}`))) {
    return { status: 'duplicate', text: `สลิปนี้ส่งมาแล้ว (เลขอ้างอิง ${ref}) จึงไม่บันทึกซ้ำ` };
  }

  const record = { id, receivedAt, ...slip, ref };
  await env.SLIPS.put(`slip:${id}`, JSON.stringify(record), { expirationTtl: SLIP_TTL });
  if (ref) await env.SLIPS.put(`ref:${ref}`, '1', { expirationTtl: REF_TTL });

  const lines = [
    `รับสลิปแล้ว ฿${slip.amount.toLocaleString('en-US', { maximumFractionDigits: 2 })}`,
    slip.sender_name && `จาก: ${slip.sender_name}`,
    slip.receiver_name && `ถึง: ${slip.receiver_name}`,
    slip.datetime && `เวลา: ${slip.datetime.replace('T', ' ')}`,
  ];
  return { status: 'saved', text: lines.filter(Boolean).join('\n') };
}

// Bank notification text -> stored like a slip, with direction 'in' or 'out'. Returns { status, text }.
async function processNotice(env, message, id, receivedAt, beforeRead = () => {}) {
  const body = String(message || '').trim().slice(0, MAX_NOTICE_CHARS);
  // Without a single digit there is no amount: chat like "hi" gets the help text without using the AI allowance
  if (!/\d/.test(body)) return { status: 'not_notice', text: HELP_TEXT };

  // The same message forwarded twice is not read twice
  const hash = await sha256Hex(enc(body));
  if (await env.SLIPS.get(`txt:${hash}`)) return { status: 'duplicate', text: 'ข้อความนี้ส่งมาแล้ว' };

  await beforeRead();
  let n;
  try {
    n = normalizeNotice(await runModel(env, {
      messages: [
        { role: 'system', content: NOTICE_PROMPT },
        { role: 'user', content: `Read this bank notification. Reply with only the JSON object.\n\n${body}` },
      ],
      max_completion_tokens: 384,
      temperature: 0,
      chat_template_kwargs: { enable_thinking: false },
    }, NOTICE_SCHEMA, 'notice'));
  } catch (err) {
    console.error('notice read failed', err);
    if (isQuotaError(err)) return { status: 'quota', text: 'วันนี้ใช้โควตาอ่านฟรีหมดแล้ว ส่งข้อความนี้ใหม่หลัง 7 โมงเช้า' };
    return { status: 'error', text: 'อ่านข้อความไม่สำเร็จ ลองส่งใหม่อีกครั้ง' };
  }
  await env.SLIPS.put(`txt:${hash}`, '1', { expirationTtl: REF_TTL });

  if (!n.is_notice || !(n.amount > 0)) {
    return { status: 'not_notice', text: `ข้อความนี้ไม่น่าจะเป็นแจ้งเตือนเงินเข้า-ออก จึงไม่ได้บันทึก\n\n${HELP_TEXT}` };
  }
  const ref = n.ref.trim();
  if (ref && (await env.SLIPS.get(`ref:${ref}`))) {
    return { status: 'duplicate', text: `รายการนี้ส่งมาแล้ว (เลขอ้างอิง ${ref}) จึงไม่บันทึกซ้ำ` };
  }

  // Same shape as a slip, so the app handles both alike; the counterparty goes on the side that is not the owner
  const record = {
    id, receivedAt, is_slip: true, amount: n.amount, datetime: n.datetime,
    sender_name: n.direction === 'in' ? n.counterparty : '',
    receiver_name: n.direction === 'out' ? n.counterparty : '',
    bank: n.bank, ref, memo: n.memo, direction: n.direction,
  };
  await env.SLIPS.put(`slip:${id}`, JSON.stringify(record), { expirationTtl: SLIP_TTL });
  if (ref) await env.SLIPS.put(`ref:${ref}`, '1', { expirationTtl: REF_TTL });

  const lines = [
    `${n.direction === 'in' ? 'รับแจ้งเงินเข้า' : 'รับแจ้งเงินออก'} ฿${n.amount.toLocaleString('en-US', { maximumFractionDigits: 2 })}`,
    n.counterparty && `${n.direction === 'in' ? 'จาก' : 'ถึง'}: ${n.counterparty}`,
    n.bank && `ธนาคาร: ${n.bank}`,
    n.datetime && `เวลา: ${n.datetime.replace('T', ' ')}`,
  ];
  return { status: 'saved', text: lines.filter(Boolean).join('\n') };
}

// POST /upload, for the iPhone Shortcut: an image (raw body) is read as a slip; text/plain (e.g. a bank SMS
// passed on by a Shortcut automation) is read as a bank notification.
// Answers in plain text so the Shortcut can show it as a notification.
async function upload(request, env) {
  if (!authorized(request, env)) return text('รหัสเชื่อมต่อไม่ถูกต้อง', 401);
  const type = (request.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (type.startsWith('text/')) {
    const message = (await request.text()).trim();
    if (!message) return text('ไม่ได้แนบข้อความมา', 400);
    const id = 'tx-' + (await sha256Hex(enc(message))).slice(0, 24);
    const result = await processNotice(env, message, id, Date.now());
    return text(result.text, 200, { 'X-Slip-Status': result.status });
  }
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (!bytes.length) return text('ไม่ได้แนบรูปมา', 400);
  const id = 'up-' + (await sha256Hex(bytes)).slice(0, 24);
  const result = await processImage(env, bytes, type.startsWith('image/') ? type : 'image/jpeg', id, Date.now());
  return text(result.text, 200, { 'X-Slip-Status': result.status });
}

async function validLineSignature(body, signature, secret) {
  if (!signature || !secret) return false;
  const key = await crypto.subtle.importKey('raw', enc(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc(body)));
  return safeEqual(toBase64(mac), signature);
}

async function downloadImage(env, messageId) {
  const res = await fetch(`https://api-data.line.me/v2/bot/message/${messageId}/content`, {
    headers: { Authorization: `Bearer ${env.LINE_CHANNEL_ACCESS_TOKEN}` },
  });
  if (!res.ok) throw new Error(`LINE content ${res.status}`);
  const type = (res.headers.get('content-type') || 'image/jpeg').split(';')[0];
  return { bytes: new Uint8Array(await res.arrayBuffer()), type };
}

async function reply(env, replyToken, text) {
  const res = await fetch('https://api.line.me/v2/bot/message/reply', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${env.LINE_CHANNEL_ACCESS_TOKEN}` },
    body: JSON.stringify({ replyToken, messages: [{ type: 'text', text }] }),
  });
  if (!res.ok) console.error('LINE reply', res.status, await res.text());
}

// Typing dots in the chat while the slip is read. Purely cosmetic.
async function showLoading(env, chatId) {
  await fetch('https://api.line.me/v2/bot/chat/loading/start', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${env.LINE_CHANNEL_ACCESS_TOKEN}` },
    body: JSON.stringify({ chatId, loadingSeconds: 60 }),
  }).catch(() => {});
}

// ---------- reading the slip (Workers AI) ----------

async function readSlip(env, bytes, mediaType) {
  if (!['image/jpeg', 'image/png', 'image/webp', 'image/gif'].includes(mediaType)) mediaType = 'image/jpeg';
  const input = {
    messages: [
      { role: 'system', content: SYSTEM_PROMPT },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Read this slip. Reply with only the JSON object.' },
          { type: 'image_url', image_url: { url: `data:${mediaType};base64,${toBase64(bytes)}`, detail: 'high' } },
        ],
      },
    ],
    max_completion_tokens: 512,
    temperature: 0,
    // Gemma 4 reasons before answering by default. Copying a few fields off a slip doesn't need it,
    // and turning it off is the main speed-up.
    chat_template_kwargs: { enable_thinking: false },
  };
  return normalizeSlip(await runModel(env, input, SLIP_SCHEMA, 'slip'));
}

// Asks the model for JSON matching schema and returns the parsed object.
async function runModel(env, input, schema, name) {
  const started = Date.now();
  let out, jsonMode = !jsonModeBroken[name];
  try {
    out = await env.AI.run(MODEL, jsonMode ? { ...input, response_format: { type: 'json_schema', json_schema: { name, schema } } } : input);
  } catch (err) {
    if (isQuotaError(err) || !jsonMode) throw err;
    // JSON mode is not guaranteed (least of all on vision input); the prompt alone also asks for JSON.
    // Remember the failure so later requests skip straight to the plain request instead of waiting twice.
    console.warn('JSON mode failed, retrying without it', err);
    jsonModeBroken[name] = true;
    jsonMode = false;
    out = await env.AI.run(MODEL, input);
  }
  // Shows in the Worker's logs: how long reading took and how many tokens it used.
  console.log(`${name} read`, { ms: Date.now() - started, jsonMode, usage: out && out.usage });
  return parseJsonLoose(modelText(out));
}

const jsonModeBroken = { slip: false, notice: false }; // lasts while this Worker instance stays warm

function isQuotaError(err) {
  return /neuron|quota|limit|429|4006/i.test(String(err && (err.message || err)));
}

// The docs show both an OpenAI-style reply (choices[0].message.content) and a { response } reply.
function modelText(out) {
  if (out == null) return '';
  if (typeof out === 'string') return out;
  const content = out.choices && out.choices[0] && out.choices[0].message ? out.choices[0].message.content : undefined;
  const v = content !== undefined ? content : out.response;
  if (Array.isArray(v)) return v.map(p => (typeof p === 'string' ? p : p.text || '')).join('');
  if (v && typeof v === 'object') return JSON.stringify(v);
  return String(v ?? '');
}

// Accepts plain JSON, JSON inside ``` fences, or JSON with text around it.
function parseJsonLoose(text) {
  const t = String(text).replace(/```(?:json)?/gi, '');
  const a = t.indexOf('{'), b = t.lastIndexOf('}');
  if (a < 0 || b < a) throw new Error('model reply has no JSON: ' + t.slice(0, 200));
  return JSON.parse(t.slice(a, b + 1));
}

function normalizeSlip(s) {
  const amount = Number(String(s.amount ?? '').replace(/[^\d.]/g, ''));
  return {
    is_slip: s.is_slip === true || s.is_slip === 'true',
    amount: Math.round(amount * 100) / 100 || 0,
    datetime: String(s.datetime || ''),
    sender_name: String(s.sender_name || ''),
    receiver_name: String(s.receiver_name || ''),
    bank: String(s.bank || ''),
    ref: String(s.ref || ''),
    memo: String(s.memo || ''),
  };
}

function normalizeNotice(s) {
  const amount = Number(String(s.amount ?? '').replace(/[^\d.]/g, ''));
  const direction = s.direction === 'in' || s.direction === 'out' ? s.direction : '';
  return {
    // Without a direction the app could not tell income from expense, so it is not kept
    is_notice: (s.is_notice === true || s.is_notice === 'true') && Boolean(direction),
    direction,
    amount: Math.round(amount * 100) / 100 || 0,
    datetime: String(s.datetime || ''),
    counterparty: String(s.counterparty || ''),
    bank: String(s.bank || ''),
    ref: String(s.ref || ''),
    memo: String(s.memo || ''),
  };
}

// ---------- app sync ----------

function authorized(request, env) {
  const h = request.headers.get('Authorization') || '';
  return Boolean(env.SYNC_KEY) && safeEqual(h, `Bearer ${env.SYNC_KEY}`);
}

async function listSlips(request, env) {
  if (!authorized(request, env)) return json({ error: 'unauthorized' }, 401);
  const slips = [];
  let cursor;
  do {
    const page = await env.SLIPS.list({ prefix: 'slip:', cursor });
    const values = await Promise.all(page.keys.map(k => env.SLIPS.get(k.name)));
    for (const v of values) if (v) slips.push(JSON.parse(v));
    cursor = page.list_complete ? null : page.cursor;
  } while (cursor);
  slips.sort((a, b) => a.receivedAt - b.receivedAt);
  return json({ slips });
}

async function ackSlips(request, env) {
  if (!authorized(request, env)) return json({ error: 'unauthorized' }, 401);
  const { ids } = await request.json();
  if (!Array.isArray(ids)) return json({ error: 'ids required' }, 400);
  await Promise.all(ids.slice(0, 200).map(id => env.SLIPS.delete(`slip:${String(id)}`)));
  return json({ ok: true });
}

// ---------- cloud backup of the app's data ----------
//
// KV keys: backup:latest (the newest upload, as sent), backup:meta (JSON: { latest, snaps }) and
// backup:snap:<savedAt> (older copies). Before an upload replaces the latest copy, that copy is kept as
// an older copy when it is from an earlier day (Thai time), came from another device, or had more than
// twice as many entries; so a wiped or wrong phone cannot destroy a good backup. Older copies are kept for
// 30 days after being replaced.

const BACKUP_MAX_BYTES = 20 * 1024 * 1024; // KV allows 25 MiB per value
const SNAP_DAYS = 30;

const thaiDay = ms => new Date(ms + 7 * 3600 * 1000).toISOString().slice(0, 10);

async function backupMeta(env) {
  const m = JSON.parse((await env.SLIPS.get('backup:meta')) || 'null');
  return m && typeof m === 'object' ? { latest: m.latest || null, snaps: Array.isArray(m.snaps) ? m.snaps : [] } : { latest: null, snaps: [] };
}

// POST /backup?device=<id> with the app's export (JSON) as the body
async function saveBackup(request, env, url) {
  if (!authorized(request, env)) return json({ error: 'unauthorized' }, 401);
  const body = await request.text();
  const bytes = enc(body).length;
  if (bytes > BACKUP_MAX_BYTES) return json({ error: 'too big' }, 413);
  let data;
  try {
    data = JSON.parse(body);
  } catch {
    return json({ error: 'not json' }, 400);
  }
  if (!data || data.app !== 'money' || !Array.isArray(data.transactions)) return json({ error: 'not a money backup' }, 400);

  const now = Date.now();
  const meta = await backupMeta(env);
  const latest = {
    savedAt: now, day: thaiDay(now), device: String(url.searchParams.get('device') || '').slice(0, 64),
    count: data.transactions.length, bytes, exportedAt: typeof data.exportedAt === 'string' ? data.exportedAt : null,
  };
  const old = meta.latest;
  if (old && (old.day !== latest.day || old.device !== latest.device || latest.count * 2 < old.count)) {
    const copy = await env.SLIPS.get('backup:latest');
    if (copy) {
      const id = String(old.savedAt);
      await env.SLIPS.put(`backup:snap:${id}`, copy, { expirationTtl: (SNAP_DAYS + 1) * 86400 });
      meta.snaps.unshift({ ...old, id, replacedAt: now });
    }
  }
  // An older copy is kept for 30 days from when a newer upload replaced it
  meta.snaps = meta.snaps.filter(s => now - (s.replacedAt || s.savedAt) < SNAP_DAYS * 86400 * 1000).slice(0, 60);
  meta.latest = latest;
  await env.SLIPS.put('backup:latest', body);
  await env.SLIPS.put('backup:meta', JSON.stringify(meta));
  return json({ ok: true, latest });
}

// GET /backups -> { latest, snaps }: what is stored, without the data itself
async function listBackups(request, env) {
  if (!authorized(request, env)) return json({ error: 'unauthorized' }, 401);
  return json(await backupMeta(env));
}

// GET /backup -> the latest copy; GET /backup?id=<savedAt> -> an older copy
async function getBackup(request, env, url) {
  if (!authorized(request, env)) return json({ error: 'unauthorized' }, 401);
  const id = url.searchParams.get('id');
  const body = await env.SLIPS.get(id ? `backup:snap:${id.replace(/\D/g, '')}` : 'backup:latest');
  if (!body) return json({ error: 'no backup' }, 404);
  return new Response(body, { headers: { 'Content-Type': 'application/json', ...CORS } });
}

// ---------- helpers ----------

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', ...CORS } });
}

function text(body, status = 200, headers = {}) {
  return new Response(body, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8', ...CORS, ...headers } });
}

async function sha256Hex(bytes) {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(d, b => b.toString(16).padStart(2, '0')).join('');
}

function enc(s) {
  return new TextEncoder().encode(s);
}

function safeEqual(a, b) {
  const x = enc(a), y = enc(b);
  if (x.length !== y.length) return false;
  return crypto.subtle.timingSafeEqual(x, y);
}

function toBase64(bytes) {
  if (bytes.toBase64) return bytes.toBase64();
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
