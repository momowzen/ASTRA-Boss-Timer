import 'dotenv/config';
import { Client, GatewayIntentBits, Partials } from 'discord.js';
import admin from 'firebase-admin';
import { readFileSync } from 'fs';
import { createServer } from 'http';
import { BOSSES_DATA, TZ_OFFSET, LANG_LIST, t, bossName } from './translations.js';
import { initVoice, connectVoice, disconnectVoice, speak, speakDefeated, speakSet, speakMissed, speakFromNotifLoop, speakSpawned, checkWorldBossTts, cleanupWorldBoss, getVoiceConnection } from './voice.js';
import { initNotifs, sendNotif, sendAllNotifsFn, removeBossReactionsFn, resetBossCycleFn, startNotifLoop } from './notifs.js';
import { initCommands, handleCommand, buildDetailedHelp, handleInteraction } from './commands.js';

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent, GatewayIntentBits.GuildMessageReactions, GatewayIntentBits.GuildVoiceStates],
  partials: [Partials.Message, Partials.Channel, Partials.Reaction]
});

try {
  const serviceAccount = JSON.parse(
    process.env.FIREBASE_SERVICE_ACCOUNT ||
    readFileSync(process.env.FIREBASE_SERVICE_ACCOUNT_PATH || './service-account.json', 'utf8')
  );
  admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
} catch (e) {
  console.error('Firebase init failed:', e.message);
  process.exit(1);
}
const db = admin.firestore();
const TZ = 'Asia/Tokyo';
const HISTORY_TTL_DAYS = 2;

let config = { channels: { en: null, ko: null, ja: null, zh: null }, voice: null, voiceLang: 'en', pingHere: false, muteKransia: false, subTrackers: {} };
let timers = {};
let notifMessageCache = new Map();
let sentSoonNotifs = new Set();
let sentSoon10Notifs = new Set();
let sentSpawnedNotifs = new Set();
let ttsSpokenMinutes = new Map();

const TTS_SPAWN_IN = {
  en: (n, m) => `${n} spawns in ${m} minute${m !== 1 ? 's' : ''}.`,
  ko: (n, m) => `${n}가 ${m}분 후 출현합니다.`,
  ja: (n, m) => `${n}は${m}分後に出現します。`,
  zh: (n, m) => `${n}将在${m}分钟后出现。`
};

const TTS_SPAWNED = {
  en: (n) => `${n} has spawned.`,
  ko: (n) => `${n}가 출현했습니다.`,
  ja: (n) => `${n}が出現しました。`,
  zh: (n) => `${n}已出现。`
};

const TTS_DEFEATED = {
  en: (n, d, t) => `${n} defeated.`,
  ko: (n, d, t) => `${n} 처치 완료.`,
  ja: (n, d, t) => `${n}討伐完了。`,
  zh: (n, d, t) => `${n}已击杀。`
};

const TTS_SET = {
  en: (n, d, t) => `${n} manually set.`,
  ko: (n, d, t) => `${n} 수동 설정 완료.`,
  ja: (n, d, t) => `${n}手動設定完了。`,
  zh: (n, d, t) => `${n}已设定。`
};

const TTS_MISSED = {
  en: (n, d, t) => `${n} missed.`,
  ko: (n, d, t) => `${n} 놓침.`,
  ja: (n, d, t) => `${n}見逃し。`,
  zh: (n, d, t) => `${n}已错过。`
};

const WORLD_BOSS_TIMES = [
  { hour: 12, minute: 0 },
  { hour: 21, minute: 0 },
];

const TTS_WORLD_BOSS_IN = {
  en: (m) => `World Boss spawns in ${m} minute${m !== 1 ? 's' : ''}.`,
  ko: (m) => `월드 보스가 ${m}분 후 출현합니다.`,
  ja: (m) => `ワールドボスは${m}分後に出現します。`,
  zh: (m) => `世界Boss将在${m}分钟后出现。`,
};

const TTS_WORLD_BOSS_SPAWNED = {
  en: 'World Boss has spawned.',
  ko: '월드 보스가 출현했습니다.',
  ja: 'ワールドボスが出現しました。',
  zh: '世界Boss已出现。',
};

const CMD_ALIAS = {
  kill: { en: 'kill', ko: '처치', ja: '討伐', zh: '击杀' },
  set: { en: 'set', ko: '설정', ja: '設定', zh: '设置' },
  miss: { en: 'miss', ko: '놓침', ja: '逃し', zh: '错过' },
  clear: { en: 'clear', ko: '초기화', ja: '解除', zh: '清除' },
  bl: { en: 'bl', ko: '목록', ja: '一覧', zh: '列表' },
  ut: { en: 'ut', ko: '곧', ja: 'まもなく', zh: '临近' },
  reset_tracker: { en: 'reset_tracker', ko: '초기화_전체', ja: '全解除', zh: '重置_全部' },
  rotation: { en: 'rotation', ko: '로테이션', ja: 'ローテーション', zh: '轮换' },
  guildnames: { en: 'guildnames', ko: '길드이름', ja: 'ギルド名', zh: '公会名' },
  ug: { en: 'ug', ko: '길드', ja: 'ギルド', zh: '公会' },
  addguild: { en: 'addguild', ko: '길드추가', ja: 'ギルド追加', zh: '添加公会' },
  assignboss: { en: 'assignboss', ko: '보스배정', ja: 'ボス割当', zh: '分配Boss' }
};

let CMD_MAP = {};
for (const [id, aliases] of Object.entries(CMD_ALIAS)) {
  for (const [lang, word] of Object.entries(aliases)) {
    CMD_MAP[word.toLowerCase()] = { id, lang };
  }
}

// ─── Tracker contexts (main + sub-trackers) ─────
function timersDocId(id) { return id === 'main' ? 'global' : `sub_${id}`; }

function makeCtx(id, binding = {}) {
  const isMain = id === 'main';
  return {
    id,
    timers: isMain ? timers : {},
    notifCache: isMain ? notifMessageCache : new Map(),
    sentSoon: isMain ? sentSoonNotifs : new Set(),
    sentSoon10: isMain ? sentSoon10Notifs : new Set(),
    sentSpawned: isMain ? sentSpawnedNotifs : new Set(),
    ttsSpoken: isMain ? ttsSpokenMinutes : new Map(),
    channel: binding.channel || null,
    lang: binding.lang || null
  };
}

const mainCtx = makeCtx('main');
const trackerCtxs = new Map([['main', mainCtx]]);

function getTrackerCtx(id) { return trackerCtxs.get(String(id)) || null; }
function allTrackerCtxs() { return [mainCtx, ...[...trackerCtxs.values()].filter(c => c.id !== 'main')]; }
function hasSubTrackers() { return Object.keys(config.subTrackers || {}).length > 0; }

function getSubBinding(channelId) {
  if (!channelId) return null;
  for (const [id, b] of Object.entries(config.subTrackers || {})) {
    if (b && b.channel === channelId) return getTrackerCtx(id);
  }
  return null;
}

function resolveTrackerByChannel(channelId) {
  const sub = getSubBinding(channelId);
  if (sub) return sub;
  const mainChans = Object.values(config.channels || {}).filter(Boolean);
  if (mainChans.length === 0 || mainChans.includes(channelId)) return mainCtx;
  return null;
}

async function loadTimersInto(ctx) {
  const doc = await db.collection('timers').doc(timersDocId(ctx.id)).get();
  const fresh = doc.exists ? (doc.data().timers || {}) : {};
  for (const key of Object.keys(ctx.timers)) delete ctx.timers[key];
  Object.assign(ctx.timers, fresh);
}

async function saveTimers(ctx) {
  const target = ctx || mainCtx;
  const clean = {};
  for (const [id, t] of Object.entries(target.timers)) {
    clean[id] = {};
    for (const [k, v] of Object.entries(t)) {
      if (v !== undefined) clean[id][k] = v;
    }
  }
  await db.collection('timers').doc(timersDocId(target.id)).set({ timers: clean }, { merge: false });
}

async function rebuildSubTrackers() {
  for (const id of [...trackerCtxs.keys()]) { if (id !== 'main') trackerCtxs.delete(id); }
  for (const [id, b] of Object.entries(config.subTrackers || {})) {
    const ctx = makeCtx(id, b);
    trackerCtxs.set(ctx.id, ctx);
    await loadTimersInto(ctx);
  }
}

async function createSubTracker(id, binding) {
  const ctx = makeCtx(String(id), binding);
  trackerCtxs.set(ctx.id, ctx);
  await loadTimersInto(ctx);
  return ctx;
}

function removeSubTracker(id) { trackerCtxs.delete(String(id)); }

// ─── Utility functions ──────────────────────────
function findBoss(query, lang = 'en') {
  const q = query.toLowerCase();
  for (const langKey of LANG_LIST) {
    const match = BOSSES_DATA.find(b => bossName(b.id, langKey).toLowerCase() === q || b.id.toLowerCase() === q);
    if (match) return match;
  }
  for (const langKey of LANG_LIST) {
    const match = BOSSES_DATA.find(b => bossName(b.id, langKey).toLowerCase().includes(q) || b.id.toLowerCase().includes(q));
    if (match) return match;
  }
  return null;
}

function getNextSpawn(boss, timersMap = timers) {
  const timer = timersMap[boss.id];
  if (boss.respawn) {
    if (timer && timer.endTime) return new Date(timer.endTime);
    return null;
  }
  if (boss.weeklyRespawns) {
    const now = Date.now();
    const base = new Date(now + TZ_OFFSET);
    let soonest = null;
    for (const { day, hour, minute } of boss.weeklyRespawns) {
      const candidate = new Date(base);
      const delta = (day + 7 - base.getUTCDay()) % 7;
      candidate.setUTCDate(base.getUTCDate() + delta);
      candidate.setUTCHours(hour, minute, 0, 0);
      let result = candidate.getTime() - TZ_OFFSET;
      if (result < now) result += 7 * 86400000;
      if (!soonest || result < soonest) soonest = result;
    }
    return soonest ? new Date(soonest) : null;
  }
  return null;
}

function formatJST(ms, lang = 'en') {
  const locales = { en: 'en-US', ko: 'ko-KR', ja: 'ja-JP', zh: 'zh-CN' };
  return new Date(ms).toLocaleString(locales[lang] || 'en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: lang !== 'ja', timeZone: TZ });
}

function formatSpawnTime(ms) {
  const d = new Date(ms + TZ_OFFSET);
  return `${String(d.getUTCMonth() + 1).padStart(2, '0')}/${String(d.getUTCDate()).padStart(2, '0')} ${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
}

function discordTs(ms, style = 'f') {
  return `<t:${Math.floor(ms / 1000)}:${style}>`;
}

function formatRemaining(ms) {
  if (ms <= 0) return '00h00m';
  const s = Math.floor(ms / 1000);
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return `${d}d${String(h).padStart(2, '0')}h${String(m).padStart(2, '0')}m`;
  return `${String(h).padStart(2, '0')}h${String(m).padStart(2, '0')}m`;
}

function visualLen(str) {
  let len = 0;
  for (const c of str) len += /[\u3000-\u303f\u3040-\u309f\u30a0-\u30ff\uff00-\uffef\u4e00-\u9faf\uac00-\ud7af]/.test(c) ? 2 : 1;
  return len;
}
function padL(str, w) { return ' '.repeat(Math.max(0, w - visualLen(str))) + str; }
function padR(str, w) { return str + ' '.repeat(Math.max(0, w - visualLen(str))); }
function padC(str, w) { const p = Math.max(0, w - visualLen(str)), l = Math.floor(p / 2); return ' '.repeat(l) + str + ' '.repeat(p - l); }

function detectLang(content) {
  const korean = (content.match(/[가-힣]/g) || []).length;
  const kana = (content.match(/[ぁ-んァ-ン]/g) || []).length;
  const han = (content.match(/[\u4e00-\u9fff]/g) || []).length;
  const simplified = (content.match(/[贝莱儿丝欧图亚军纳赛毕苏测试达尔库鲁玛温维爱诺弥清列重配击设错轮会临预现将记录认导]/g) || []).length;
  if (korean > 0 && korean >= kana) return 'ko';
  if (kana > 0) return 'ja';
  if (simplified > 0) return 'zh';
  if (han > 0) return 'ja';
  return 'en';
}

// ─── Config migration ──────────────────────────
function migrateConfig(data) {
  if (data.rotation && typeof data.rotation === 'object' && !data.rotation.type && !data.rotation.order) {
    const oldRotation = data.rotation;
    const oldGuildNames = data.guildNames || {};

    const order = Object.keys(oldGuildNames).map(String);

    const bossGuild = {};
    for (const [bossId, guildNum] of Object.entries(oldRotation)) {
      const guildName = oldGuildNames[String(guildNum)] || String(guildNum);
      bossGuild[bossId] = guildName;
    }

    const newGuildNames = {};
    for (const [num, name] of Object.entries(oldGuildNames)) {
      newGuildNames[name] = name;
    }

    data.rotation = {
      type: null,
      flipDay: null,
      flipHour: null,
      flipMinute: null,
      order,
      activeIdx: 0,
      bossGuild,
      lastRotatedAt: 0
    };
    data.guildNames = newGuildNames;
  }

  if (data.rotation) {
    if (!data.rotation.type) data.rotation.type = null;
    if (!data.rotation.order) data.rotation.order = [];
    if (!data.rotation.activeIdx && data.rotation.activeIdx !== 0) data.rotation.activeIdx = 0;
    if (!data.rotation.bossGuild) data.rotation.bossGuild = {};
    if (!data.rotation.flipDay && data.rotation.flipDay !== 0) data.rotation.flipDay = null;
    if (!data.rotation.flipHour && data.rotation.flipHour !== 0) data.rotation.flipHour = null;
    if (!data.rotation.flipMinute && data.rotation.flipMinute !== 0) data.rotation.flipMinute = null;
    if (!data.rotation.lastRotatedAt) data.rotation.lastRotatedAt = 0;
  }

  if (!data.subTrackers || typeof data.subTrackers !== 'object') data.subTrackers = {};

  if (!data.channels || typeof data.channels !== 'object') data.channels = { en: null, ko: null, ja: null, zh: null };
  else if (!('zh' in data.channels)) data.channels.zh = null;

  if (typeof data.muteKransia !== 'boolean') data.muteKransia = false;

  return data;
}

// ─── Config & Timer persistence ─────────────────
async function loadConfig() {
  const doc = await db.collection('config').doc('discordBot').get();
  if (doc.exists) {
    const data = migrateConfig(doc.data());
    for (const key of Object.keys(config)) delete config[key];
    Object.assign(config, { channels: { en: null, ko: null, ja: null, zh: null }, voice: null, voiceLang: 'en', pingHere: false, muteKransia: false, subTrackers: {} }, data);
    if (config.voice && typeof config.voice === 'object') config.voice = config.voice.en || null;
  }
}

async function saveConfig() {
  await db.collection('config').doc('discordBot').set(config, { merge: false });
}

async function addHistory(bossId, type, timestamp, trackerId = 'main') {
  try {
    await db.collection('history').add({
      bossId, type, timestamp, tracker: String(trackerId),
      expiresAt: new Date(timestamp + HISTORY_TTL_DAYS * 86400000)
    });
  } catch (e) { console.error('History err:', e); }
}

// ─── Initialize modules ─────────────────────────
initVoice({
  client, config, bossName, TZ, TZ_OFFSET,
  TTS_SPAWN_IN, TTS_SPAWNED, TTS_DEFEATED, TTS_SET, TTS_MISSED,
  WORLD_BOSS_TIMES, TTS_WORLD_BOSS_IN, TTS_WORLD_BOSS_SPAWNED
});

initNotifs({
  client, config, db, timers, bossName, t, formatJST,
  LANG_LIST, BOSSES_DATA, getNextSpawn, TZ_OFFSET,
  notifMessageCache, sentSoonNotifs, sentSpawnedNotifs, ttsSpokenMinutes,
  mainCtx, allTrackerCtxs,
  formatTs: discordTs,
  speak: (text) => speak(text),
  speakFromNotifLoop: (bn, m, tid) => speakFromNotifLoop(bn, m, tid),
  speakSpawned: (bn, tid) => speakSpawned(bn, tid),
  saveConfig,
  saveTimers
});

const sendAllNotifs = sendAllNotifsFn;
const removeBossReactions = removeBossReactionsFn;
const resetBossCycle = resetBossCycleFn;

initCommands({
  config, timers, db, bossName, t, formatJST,
  BOSSES_DATA, TZ_OFFSET, LANG_LIST,
  findBoss, getNextSpawn, formatSpawnTime, formatRemaining,
  visualLen, padL, padC, padR, detectLang,
  formatTs: discordTs,
  CMD_ALIAS, CMD_MAP,
  sendAllNotifs, removeBossReactions, resetBossCycle,
  saveTimers, addHistory, saveConfig,
  mainCtx, resolveTrackerByChannel, getSubBinding, hasSubTrackers,
  createSubTracker, removeSubTracker,
  speakDefeated: (bid, end, tid) => speakDefeated(bid, end, BOSSES_DATA, tid),
  speakSet: (bid, end, tid) => speakSet(bid, end, BOSSES_DATA, tid),
  speakMissed: (bid, end, tid) => speakMissed(bid, end, BOSSES_DATA, tid),
  connectVoice: () => connectVoice(),
  disconnectVoice: () => disconnectVoice(),
  notifMessageCache
});

// ─── Discord event handlers ─────────────────────
client.on('messageCreate', async (msg) => {
  if (msg.author.bot) return;
  const content = msg.content.trim().toLowerCase();
  if (!content) return;

  const tracker = resolveTrackerByChannel(msg.channel.id);
  if (!tracker) return;

  if (content === 'astra help' || content === 'astra' || content.match(/^astra\s+help$/i)) {
    return msg.reply(buildDetailedHelp('en').slice(0, 2000));
  }
  if (content === '도움' || content === '도움말') {
    return msg.reply(buildDetailedHelp('ko').slice(0, 2000));
  }
  if (content === 'へるぷ') {
    return msg.reply(buildDetailedHelp('ja').slice(0, 2000));
  }
  if (content === '帮助' || content === '说明') {
    return msg.reply(buildDetailedHelp('zh').slice(0, 2000));
  }

  if (content === '/setup' || content.startsWith('/setup ')) {
    return msg.reply('Use `/setup` with Discord slash commands:\n`/setup <en_channel> <ko_channel> <ja_channel> [voice_channel] [voice_lang]`');
  }

  const resolved = (function resolveCommand(raw) {
    const lower = raw.toLowerCase();
    return CMD_MAP[lower] || null;
  })(msg.content.trim().split(/\s+/)[0]);
  if (resolved || content === '/tracker_commands' || /\S/.test(msg.content.trim())) {
    try {
      await handleCommand(msg, tracker);
    } catch (e) {
      console.error('Command error:', e);
    }
  }
});

client.on('interactionCreate', async (interaction) => {
  try {
    await handleInteraction(interaction);
  } catch (e) {
    console.error('Interaction error:', e);
  }
});

client.once('clientReady', async () => {
  console.log(`✅ Bot logged in as ${client.user.tag}`);
  await loadConfig();
  console.log(`✅ Voice channel: ${config.voice ? config.voice : 'not configured'}`);
  await loadTimersInto(mainCtx);
  await rebuildSubTrackers();
  {
    const parts = [`main (${Object.keys(mainCtx.timers).length} timers)`];
    for (const c of allTrackerCtxs()) {
      if (c.id !== 'main') parts.push(`sub ${c.id} ${c.lang} #${c.channel} (${Object.keys(c.timers).length} timers)`);
    }
    console.log(`✅ Trackers: ${parts.join(' | ')}`);
  }

  async function cleanupHistory() {
    try {
      const cutoff = new Date(Date.now() - HISTORY_TTL_DAYS * 86400000);
      const oldDocs = await db.collection('history').where('timestamp', '<', cutoff.getTime()).limit(500).get();
      const batch = db.batch();
      for (const doc of oldDocs.docs) batch.delete(doc.ref);
      await batch.commit();
      if (oldDocs.size > 0) console.log(`Cleaned up ${oldDocs.size} old history entries`);
    } catch (e) { console.error('History cleanup error:', e.message); }
  }
  await cleanupHistory();
  setInterval(cleanupHistory, 86400000);

  try {
    const snapshot = await db.collection('notifications').where('type', '==', 'spawning').get();
    for (const doc of snapshot.docs) {
      const data = doc.data();
      const ctx = getTrackerCtx(data.tracker || 'main');
      if (!ctx) { await doc.ref.delete(); continue; }
      const timer = ctx.timers[data.bossId];
      const docEndTime = parseInt(doc.id.split('_').pop());
      if (!docEndTime) continue;
      const langs = ctx.id === 'main' ? LANG_LIST : [ctx.lang];
      const channelFor = (l) => ctx.id === 'main'
        ? (config.channels[l] ? client.channels.cache.get(config.channels[l]) : null)
        : (ctx.channel ? client.channels.cache.get(ctx.channel) : null);
      if (timer && timer.endTime === docEndTime) {
        const msgs = {};
        for (const l of langs) {
          if (data[l]) {
            const channel = channelFor(l);
            if (channel) {
              try { msgs[l] = await channel.messages.fetch(data[l]); } catch {}
            }
          }
        }
        if (Object.keys(msgs).length > 0) {
          ctx.notifCache.set(data.bossId, msgs);
          ctx.sentSoon10.add(`${data.bossId}_${docEndTime}`);
        }
      } else {
        for (const l of langs) {
          if (data[l]) {
            const channel = channelFor(l);
            if (channel) {
              try {
                const msg = await channel.messages.fetch(data[l]);
                await msg.edit({ components: [] });
              } catch {}
            }
          }
        }
        await doc.ref.delete();
      }
    }
  } catch (e) {
    console.error('Notification cleanup error:', e);
  }

  startNotifLoop();

  // World boss TTS check
  setInterval(() => {
    checkWorldBossTts(Date.now());
  }, 3000);

  // World boss cleanup
  setInterval(() => {
    cleanupWorldBoss();
  }, 3600000);

  // Periodically prune old notification docs
  setInterval(async () => {
    try {
      const cutoff = Date.now() - 30 * 60 * 1000;
      const oldDocs = await db.collection('notifications').where('timestamp', '<', cutoff).limit(100).get();
      const batch = db.batch();
      let count = 0;
      for (const doc of oldDocs.docs) {
        const data = doc.data();
        const ctx = getTrackerCtx(data.tracker || 'main');
        if (!ctx) { batch.delete(doc.ref); count++; continue; }
        const timer = ctx.timers[data.bossId];
        if (data.type === 'spawning' && timer && timer.endTime) continue;
        batch.delete(doc.ref);
        count++;
      }
      if (count > 0) { await batch.commit(); console.log(`Pruned ${count} old notification docs`); }
    } catch (e) { console.error('Notification prune error:', e.message); }
  }, 3600000);

  // Weekly rotation flip check (every 15 minutes)
  setInterval(async () => {
    try {
      const rot = config.rotation || {};
      if (rot.type !== 'weekly' || !rot.order || rot.order.length < 2) return;
      if (rot.flipDay == null || rot.flipHour == null || rot.flipMinute == null) return;

      const now = Date.now();
      const jstNow = new Date(now + TZ_OFFSET);
      const jstDay = jstNow.getUTCDay();
      const jstHour = jstNow.getUTCHours();
      const jstMinute = jstNow.getUTCMinutes();

      const nowSeconds = jstHour * 3600 + jstMinute * 60 + jstNow.getUTCSeconds();
      const flipSeconds = rot.flipHour * 3600 + rot.flipMinute * 60;

      let daysSinceFlipDay = (jstDay - rot.flipDay + 7) % 7;

      if (daysSinceFlipDay === 0) {
        const diff = nowSeconds - flipSeconds;
        if (diff >= 0 && diff < 1800) {
          const lastRotatedAt = rot.lastRotatedAt || 0;
          const flipTimestamp = Date.UTC(jstNow.getUTCFullYear(), jstNow.getUTCMonth(), jstNow.getUTCDate(), rot.flipHour, rot.flipMinute) - TZ_OFFSET;

          if (lastRotatedAt < flipTimestamp) {
            rot.lastRotatedAt = now;
            rot.activeIdx = ((rot.activeIdx || 0) + 1) % rot.order.length;
            const newGuild = rot.order[rot.activeIdx];

            if (rot.bossGuild) {
              for (const bossId of Object.keys(rot.bossGuild)) {
                const curIdx = rot.order.indexOf(rot.bossGuild[bossId]);
                rot.bossGuild[bossId] = curIdx === -1 ? newGuild : rot.order[(curIdx + 1) % rot.order.length];
              }
            }

            config.rotation = rot;
            await saveConfig();
            console.log(`[ROTATION] Weekly flip: now at guild "${newGuild}" (idx ${rot.activeIdx})`);

            const grouped = {};
            for (const [bossId, guild] of Object.entries(rot.bossGuild || {})) {
              if (!grouped[guild]) grouped[guild] = [];
              grouped[guild].push(bossId);
            }
            const buildLine = (lang) => {
              const lines = [`**[**\`ROTATION\`**] ${t('rotationFlipComplete', lang)}**`];
              for (const guild of rot.order) {
                const bosses = (grouped[guild] || []).map(id => bossName(id, lang));
                if (bosses.length) lines.push(`**${guild}**: ${bosses.join(', ')}`);
              }
              return lines.join('\n');
            };
            await sendAllNotifsFn({ en: buildLine('en'), ko: buildLine('ko'), ja: buildLine('ja'), zh: buildLine('zh') });
          }
        }
      }
    } catch (e) {
      console.error('[ROTATION] Weekly flip error:', e);
    }
  }, 900000);

  const commands = [{
    name: 'setup',
    nameLocalizations: { ko: '설정', ja: 'せってい', 'zh-CN': '设置' },
    description: 'Configure notification channels',
    descriptionLocalizations: { ko: '알림 채널 설정', ja: '通知チャンネルを設定', 'zh-CN': '配置通知频道' },
    options: [
      { name: 'english_channel', nameLocalizations: { ko: '영어_채널', ja: '英語チャンネル', 'zh-CN': '英语频道' }, description: 'English notification channel', type: 7, required: false, descriptionLocalizations: { ko: '영어 알림 채널', ja: '英語通知チャンネル', 'zh-CN': '英语通知频道' } },
      { name: 'korean_channel', nameLocalizations: { ko: '한국어_채널', ja: '韓国語チャンネル', 'zh-CN': '韩语频道' }, description: 'Korean notification channel', type: 7, required: false, descriptionLocalizations: { ko: '한국어 알림 채널', ja: '韓国語通知チャンネル', 'zh-CN': '韩语通知频道' } },
      { name: 'japanese_channel', nameLocalizations: { ko: '일본어_채널', ja: '日本語チャンネル', 'zh-CN': '日语频道' }, description: 'Japanese notification channel', type: 7, required: false, descriptionLocalizations: { ko: '일본어 알림 채널', ja: '日本語通知チャンネル', 'zh-CN': '日语通知频道' } },
      { name: 'chinese_channel', nameLocalizations: { ko: '중국어_채널', ja: '中国語チャンネル', 'zh-CN': '中文频道' }, description: 'Chinese notification channel', type: 7, required: false, descriptionLocalizations: { ko: '중국어 알림 채널', ja: '中国語通知チャンネル', 'zh-CN': '中文通知频道' } },
      { name: 'voice_channel', nameLocalizations: { ko: '음성_채널', ja: '音声チャンネル', 'zh-CN': '语音频道' }, description: 'Voice channel (optional)', type: 7, required: false, channel_types: [2, 13], descriptionLocalizations: { ko: '음성 채널 (선택)', ja: '音声チャンネル（任意）', 'zh-CN': '语音频道（可选）' } },
      { name: 'voice_language', nameLocalizations: { ko: '음성_언어', ja: '音声言語', 'zh-CN': '语音语言' }, description: 'Voice language', type: 3, required: false,
        descriptionLocalizations: { ko: '음성 언어', ja: '音声言語', 'zh-CN': '语音语言' },
        choices: [
          { name: 'English', value: 'en' },
          { name: 'Korean', value: 'ko' },
          { name: 'Japanese', value: 'ja' },
          { name: 'Chinese', value: 'zh' }
        ]
      },
      { name: 'ping_here', nameLocalizations: { ko: '여기_멘션', ja: 'ここメンション', 'zh-CN': '此处提及' }, description: '@here ping on spawn warnings', type: 5, required: false, descriptionLocalizations: { ko: '출현 알림 @here 멘션', ja: '出現通知で@hereメンション', 'zh-CN': '出现提醒时@here' } },
      { name: 'mute_kransia', nameLocalizations: { ko: '크란시아_음소거', ja: 'クランシア_ミュート', 'zh-CN': '静音克兰西亚' }, description: 'Mute Kransia boss notifications (Motti, Icaruthia, Lucus, Nevaeh)', type: 5, required: false, descriptionLocalizations: { ko: '크란시아 보스 알림 음소거 (모티, 이카루시아, 루크스, 네바)', ja: 'クランシアボス通知をミュート (モティ、イカルシア、ルクス、ネバ)', 'zh-CN': '静音克兰西亚Boss通知（莫蒂、伊卡露西雅、鲁库斯、涅巴）' } }
    ]
  }, {
    name: 'astra',
    nameLocalizations: { ko: '도움말', ja: 'へるぷ', 'zh-CN': '帮助' },
    description: 'Show all tracker commands with detailed guide',
    descriptionLocalizations: { ko: '모든 명령어와 상세 가이드 표시', ja: '全コマンドと詳細ガイドを表示', 'zh-CN': '显示所有命令和详细指南' }
  }, {
    name: 'import',
    nameLocalizations: { ko: '가져오기', ja: 'いんぽーと', 'zh-CN': '导入' },
    description: 'Import boss timers from paste data',
    descriptionLocalizations: { ko: '붙여넣기 데이터에서 보스 타이머 가져오기', ja: '貼り付けデータからボスタイマーをインポート', 'zh-CN': '从粘贴数据导入Boss计时' }
  }, {
    name: 'export',
    nameLocalizations: { ko: '내보내기', ja: 'エクスポート', 'zh-CN': '导出' },
    description: 'Export all boss timers as text',
    descriptionLocalizations: { ko: '모든 보스 타이머를 텍스트로 내보내기', ja: '全ボスタイマーをテキストでエクスポート', 'zh-CN': '将所有Boss计时导出为文本' }
  }, {
    name: 'rotation',
    nameLocalizations: { ko: '로테이션', ja: 'ローテーション', 'zh-CN': '轮换' },
    description: 'Configure guild rotation',
    descriptionLocalizations: { ko: '길드 로테이션 설정', ja: 'ギルドローテーション設定', 'zh-CN': '配置公会轮换' },
    options: [
      {
        name: 'type',
        nameLocalizations: { ko: '유형', ja: 'タイプ', 'zh-CN': '类型' },
        description: 'Set rotation type',
        type: 3,
        required: false,
        descriptionLocalizations: { ko: '로테이션 유형 설정', ja: 'ローテーションタイプ設定', 'zh-CN': '设置轮换类型' },
        choices: [
          { name: 'kill', value: 'kill' },
          { name: 'weekly', value: 'weekly' },
          { name: 'none', value: 'none' }
        ]
      },
      {
        name: 'action',
        nameLocalizations: { ko: '동작', ja: 'アクション', 'zh-CN': '动作' },
        description: 'Rotation action',
        type: 3,
        required: false,
        descriptionLocalizations: { ko: '로테이션 동작', ja: 'ローテーションアクション', 'zh-CN': '轮换操作' },
        choices: [
          { name: 'clear', value: 'clear' },
          { name: 'status', value: 'status' }
        ]
      },
      {
        name: 'flip_day',
        nameLocalizations: { ko: '전환_요일', ja: '切替曜日', 'zh-CN': '切换星期' },
        description: 'Weekly flip day (for flipday)',
        type: 3,
        required: false,
        descriptionLocalizations: { ko: '주간 전환 요일', ja: '週間切替曜日', 'zh-CN': '每周切换的星期' },
        choices: [
          { name: 'Sun', value: 'sun' },
          { name: 'Mon', value: 'mon' },
          { name: 'Tue', value: 'tue' },
          { name: 'Wed', value: 'wed' },
          { name: 'Thu', value: 'thu' },
          { name: 'Fri', value: 'fri' },
          { name: 'Sat', value: 'sat' }
        ]
      },
      {
        name: 'flip_time',
        nameLocalizations: { ko: '전환_시간', ja: '切替時間', 'zh-CN': '切换时间' },
        description: 'Weekly flip time HH:MM (JST)',
        type: 3,
        required: false,
        descriptionLocalizations: { ko: '주간 전환 시간 HH:MM (JST)', ja: '週間切替時間 HH:MM (JST)', 'zh-CN': '每周切换时间 HH:MM (JST)' }
      }
    ]
  }, {
    name: 'addguild',
    nameLocalizations: { ko: '길드추가', ja: 'ギルド追加', 'zh-CN': '添加公会' },
    description: 'Register guilds for rotation',
    descriptionLocalizations: { ko: '로테이션용 길드 등록', ja: 'ローテーション用ギルド登録', 'zh-CN': '为轮换注册公会' },
    options: [
      {
        name: 'action',
        nameLocalizations: { ko: '동작', ja: 'アクション', 'zh-CN': '动作' },
        description: 'Action to perform',
        type: 3,
        required: false,
        descriptionLocalizations: { ko: '수행할 동작', ja: '実行するアクション', 'zh-CN': '要执行的操作' },
        choices: [
          { name: 'clear', value: 'clear' },
          { name: 'list', value: 'list' }
        ]
      },
      {
        name: 'remove_guild',
        nameLocalizations: { ko: '제거할_길드', ja: '削除ギルド', 'zh-CN': '要移除的公会' },
        description: 'Guild name to remove',
        type: 3,
        required: false,
        descriptionLocalizations: { ko: '제거할 길드 이름', ja: '削除するギルド名', 'zh-CN': '要移除的公会名' }
      },
      {
        name: 'guild_names',
        nameLocalizations: { ko: '길드_이름들', ja: 'ギルド名', 'zh-CN': '公会名称' },
        description: 'Guild names to add (space-separated)',
        type: 3,
        required: false,
        descriptionLocalizations: { ko: '추가할 길드 이름 (공백 구분)', ja: '追加するギルド名（スペース区切り）', 'zh-CN': '要添加的公会名（空格分隔）' }
      }
    ]
  }, {
    name: 'assignboss',
    nameLocalizations: { ko: '보스배정', ja: 'ボス割当', 'zh-CN': '分配boss' },
    description: 'Assign bosses to a guild',
    descriptionLocalizations: { ko: '길드에 보스 배정', ja: 'ギルドにボスを割り当て', 'zh-CN': '将Boss分配给公会' },
    options: [
      {
        name: 'guild',
        nameLocalizations: { ko: '길드', ja: 'ギルド', 'zh-CN': '公会' },
        description: 'Guild name to assign bosses to',
        type: 3,
        required: true,
        descriptionLocalizations: { ko: '보스를 배정할 길드', ja: 'ボスを割り当てるギルド', 'zh-CN': '要分配Boss的公会' }
      }
    ]
  }, {
    name: 'setsubtracker',
    nameLocalizations: { ko: '서브트래커설정', ja: 'サブトラッカー設定', 'zh-CN': '子追踪器设置' },
    description: 'Bind a channel to an independent sub-tracker (2, 3, 4...)',
    descriptionLocalizations: { ko: '독립 서브 트래커 채널 연결 (2, 3, 4...)', ja: '独立サブトラッカーのチャンネル設定 (2, 3, 4...)', 'zh-CN': '将频道绑定到独立子追踪器 (2, 3, 4...)' },
    options: [
      {
        name: 'action',
        nameLocalizations: { ko: '동작', ja: 'アクション', 'zh-CN': '动作' },
        description: 'Action (default: set)',
        type: 3,
        required: false,
        descriptionLocalizations: { ko: '동작 (기본: 설정)', ja: 'アクション（デフォルト: 設定）', 'zh-CN': '操作（默认：set）' },
        choices: [
          { name: 'Set', value: 'set' },
          { name: 'Remove', value: 'remove' },
          { name: 'List', value: 'list' }
        ]
      },
      {
        name: 'tracker',
        nameLocalizations: { ko: '트래커', ja: 'トラッカー', 'zh-CN': '追踪器' },
        description: 'Tracker number (2, 3, 4...)',
        type: 4,
        required: false,
        min_value: 2,
        descriptionLocalizations: { ko: '트래커 번호 (2, 3, 4...)', ja: 'トラッカー番号 (2, 3, 4...)', 'zh-CN': '追踪器编号 (2, 3, 4...)' }
      },
      {
        name: 'channel',
        nameLocalizations: { ko: '채널', ja: 'チャンネル', 'zh-CN': '频道' },
        description: 'Channel to bind this tracker to',
        type: 7,
        required: false,
        channel_types: [0, 5],
        descriptionLocalizations: { ko: '이 트래커를 연결할 채널', ja: 'このトラッカーを紐付けるチャンネル', 'zh-CN': '要绑定的频道' }
      },
      {
        name: 'language',
        nameLocalizations: { ko: '언어', ja: '言語', 'zh-CN': '语言' },
        description: 'Notification/list language for this tracker',
        type: 3,
        required: false,
        descriptionLocalizations: { ko: '이 트래커의 알림/목록 언어', ja: 'このトラッカーの通知/一覧言語', 'zh-CN': '此追踪器的通知/列表语言' },
        choices: [
          { name: 'eng', value: 'en' },
          { name: 'ko', value: 'ko' },
          { name: 'ja', value: 'ja' },
          { name: '中文', value: 'zh' }
        ]
      },
      {
        name: 'mute_kransia',
        nameLocalizations: { ko: '크란시아_음소거', ja: 'クランシア_ミュート', 'zh-CN': '静音克兰西亚' },
        description: 'Mute Kransia boss notifications for this tracker',
        type: 5,
        required: false,
        descriptionLocalizations: { ko: '이 트래커의 크란시아 보스 알림 음소거', ja: 'このトラッカーのクランシアボス通知をミュート', 'zh-CN': '静音此追踪器的克兰西亚Boss通知' }
      }
    ]
  }, {
    name: 'adminastra',
    description: 'Show all slash commands',
    descriptionLocalizations: { ko: '모든 슬래시 명령어 표시', ja: 'すべてのスラッシュコマンドを表示', 'zh-CN': '显示所有斜杠命令' }
  }];

  try {
    await client.application.commands.set(commands);
    console.log('✅ Slash commands registered');
  } catch (e) {
    console.error('Slash command registration error:', e);
  }

  client.user.setActivity('📖 Help: astra | 도움말 | へるぷ', { type: 0 });
});

const server = createServer((_, res) => { res.writeHead(200); res.end('OK'); });
const PORT = process.env.PORT || 8080;
server.listen(PORT, '0.0.0.0', () => console.log(`Health check server on port ${PORT}`));

client.login(process.env.DISCORD_TOKEN);
