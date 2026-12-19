import { joinVoiceChannel, createAudioPlayer, createAudioResource, AudioPlayerStatus, VoiceConnectionStatus, entersState } from '@discordjs/voice';
import { PermissionsBitField } from 'discord.js';
import { Readable } from 'stream';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { tmpdir } from 'os';
import { join } from 'path';
import { readFile, unlink } from 'fs/promises';
import { randomUUID } from 'crypto';

const execFileAsync = promisify(execFile);

let client, config, bossNameFn, TZ, TZ_OFFSET;
let TTS_SPAWN_IN, TTS_SPAWNED, TTS_DEFEATED, TTS_SET, TTS_MISSED;
let WORLD_BOSS_TIMES, TTS_WORLD_BOSS_IN, TTS_WORLD_BOSS_SPAWNED;

const VOICES = {
  en: 'en-US-AriaNeural',
  ko: 'ko-KR-SunHiNeural',
  ja: 'ja-JP-NanamiNeural',
  zh: 'zh-CN-XiaoxiaoNeural',
};

let audioPlayer = null;
let voiceConnection = null;
let speakQueue = [];
let isSpeaking = false;
let idleTimer = null;
let connectingPromise = null;
let connectingVoiceId = null;
let connectionEpoch = 0;
let sentWorldBossSpawned = new Set();
let ttsWorldBossMinutes = new Map();
let warnedNoVoice = false;

export function initVoice(deps) {
  client = deps.client;
  config = deps.config;
  bossNameFn = deps.bossName;
  TZ = deps.TZ;
  TZ_OFFSET = deps.TZ_OFFSET;
  TTS_SPAWN_IN = deps.TTS_SPAWN_IN;
  TTS_SPAWNED = deps.TTS_SPAWNED;
  TTS_DEFEATED = deps.TTS_DEFEATED;
  TTS_SET = deps.TTS_SET;
  TTS_MISSED = deps.TTS_MISSED;
  WORLD_BOSS_TIMES = deps.WORLD_BOSS_TIMES;
  TTS_WORLD_BOSS_IN = deps.TTS_WORLD_BOSS_IN;
  TTS_WORLD_BOSS_SPAWNED = deps.TTS_WORLD_BOSS_SPAWNED;
}

export function getVoiceConnection() { return voiceConnection; }

export function disconnectVoice() {
  connectionEpoch++;
  if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
  const conn = voiceConnection;
  voiceConnection = null;
  audioPlayer = null; isSpeaking = false; speakQueue = [];
  if (conn && conn.state.status !== VoiceConnectionStatus.Destroyed) {
    try { conn.destroy(); } catch (e) { console.warn('[VOICE] destroy failed:', e.message); }
  }
}

export async function connectVoice() {
  const voiceId = config.voice;
  if (!voiceId) return;
  if (voiceConnection && voiceConnection.state.status !== VoiceConnectionStatus.Destroyed) return;
  if (voiceConnection) {
    // Drop a stale destroyed connection so we can rejoin.
    voiceConnection = null;
    audioPlayer = null;
  }
  if (connectingPromise && connectingVoiceId === voiceId) return connectingPromise;

  const epoch = connectionEpoch;
  const attempt = (async () => {
    try {
      const channel = await client.channels.fetch(voiceId);
      if (epoch !== connectionEpoch || config.voice !== voiceId) return;
      if (!channel) { console.warn('[VOICE] configured voice channel not found:', voiceId); return; }
      if (!channel.isVoiceBased()) { console.warn('[VOICE] configured channel is not a voice channel:', voiceId); return; }
      const guild = channel.guild;

      try {
        const perms = channel.permissionsFor?.(guild.members?.me);
        if (perms) {
          const missing = [];
          if (!perms.has(PermissionsBitField.Flags.ViewChannel)) missing.push('View Channel');
          if (!perms.has(PermissionsBitField.Flags.Connect)) missing.push('Connect');
          if (!perms.has(PermissionsBitField.Flags.Speak)) missing.push('Speak');
          if (missing.length) console.warn(`[VOICE] Missing permissions in channel ${voiceId}: ${missing.join(', ')}`);
        }
      } catch {}

      const player = createAudioPlayer();
      audioPlayer = player;
      player.on('error', e => {
        console.error('[VOICE] Audio player error:', e.message);
        isSpeaking = false;
        if (speakQueue.length) speak(speakQueue.shift());
      });
      player.on(AudioPlayerStatus.Idle, () => {
        isSpeaking = false;
        if (speakQueue.length) {
          speak(speakQueue.shift());
        } else {
          idleTimer = setTimeout(() => disconnectVoice(), 300000);
        }
      });

      const conn = joinVoiceChannel({
        channelId: voiceId, guildId: guild.id,
        adapterCreator: guild.voiceAdapterCreator
      });
      voiceConnection = conn;

      conn.on('stateChange', (oldState, newState) => {
        const extra = newState.closeCode ? ` (closeCode=${newState.closeCode})` : '';
        console.log(`[VOICE] Connection state: ${oldState.status} -> ${newState.status}${extra}`);
      });
      conn.on('error', e => console.error('[VOICE] Connection error:', e.message));
      conn.on(VoiceConnectionStatus.Ready, () => console.log(`[VOICE] Connected to voice channel ${voiceId}`));
      conn.on(VoiceConnectionStatus.Disconnected, async () => {
        const { reason, closeCode } = conn.state;
        console.warn(`[VOICE] Disconnected from voice (reason=${reason}${closeCode ? `, closeCode=${closeCode}` : ''})`);
        if (closeCode === 4014) {
          console.warn('[VOICE] Voice close code 4014: missing Connect permission or channel rejected the bot.');
          if (voiceConnection === conn) disconnectVoice();
          return;
        }
        try {
          await Promise.race([
            entersState(conn, VoiceConnectionStatus.Signalling, 5000),
            entersState(conn, VoiceConnectionStatus.Connecting, 5000)
          ]);
        } catch {
          console.warn('[VOICE] Could not reconnect; leaving voice. Check channel permissions / network.');
          if (voiceConnection === conn) disconnectVoice();
        }
      });
      conn.subscribe(player);
    } catch (e) { console.error('[VOICE] Connect error:', e.message); }
  })();

  connectingPromise = attempt;
  connectingVoiceId = voiceId;
  try {
    await attempt;
  } finally {
    if (connectingPromise === attempt) { connectingPromise = null; connectingVoiceId = null; }
  }
}

export async function speak(text) {
  if (!config.voice) {
    if (!warnedNoVoice) { warnedNoVoice = true; console.warn('[VOICE] TTS requested but no voice channel is configured (/setup voice_channel)'); }
    return;
  }
  if (!voiceConnection || voiceConnection.state.status === VoiceConnectionStatus.Destroyed) await connectVoice();
  if (!voiceConnection || !audioPlayer || voiceConnection.state.status === VoiceConnectionStatus.Destroyed) return;
  if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
  if (isSpeaking || audioPlayer.state.status !== AudioPlayerStatus.Idle) {
    speakQueue.push(text);
    return;
  }
  isSpeaking = true;
  try {
    const lang = config.voiceLang || 'en';
    const voice = VOICES[lang] || VOICES.en;
    const tmpFile = join(tmpdir(), `tts-${randomUUID()}.mp3`);
    const args = ['--text', text, '--voice', voice, '--write-media', tmpFile];
    if (process.env.EDGE_TTS_PROXY) args.push('--proxy', process.env.EDGE_TTS_PROXY);
    try {
      let lastErr;
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          await execFileAsync('edge-tts', args, { timeout: 20000 });
          lastErr = null;
          break;
        } catch (err) {
          lastErr = err;
          await unlink(tmpFile).catch(() => {});
          if (attempt < 3) await new Promise(r => setTimeout(r, 1000 * attempt));
        }
      }
      if (lastErr) throw lastErr;
      const data = await readFile(tmpFile);
      if (!data || data.length === 0) throw new Error('edge-tts produced no audio');
      audioPlayer.play(createAudioResource(Readable.from(data)));
    } finally {
      await unlink(tmpFile).catch(() => {});
    }
  } catch (e) { console.error(`[TTS] error (voice=${VOICES[config.voiceLang || 'en'] || VOICES.en}):`, e.stderr || e.message); isSpeaking = false; }
}

function buildSpawnStrings(nextRespawnTime) {
  const locale = { en: 'en-US', ko: 'ko-KR', ja: 'ja-JP', zh: 'zh-CN' }[config.voiceLang] || 'en-US';
  const dateStr = new Date(nextRespawnTime).toLocaleString(locale, { month: 'short', day: 'numeric', timeZone: TZ });
  const timeStr = new Date(nextRespawnTime).toLocaleString(locale, { hour: '2-digit', minute: '2-digit', hour12: config.voiceLang !== 'ja', timeZone: TZ });
  return [dateStr, timeStr];
}

export function speakDefeated(bossId, nextRespawnTime, BOSSES_DATA, trackerId = 'main') {
  if (trackerId !== 'main') return;
  const boss = BOSSES_DATA.find(b => b.id === bossId);
  if (!boss) return;
  const [dateStr, timeStr] = buildSpawnStrings(nextRespawnTime);
  const fn = TTS_DEFEATED[config.voiceLang] || TTS_DEFEATED.en;
  speak(fn(bossNameFn(bossId, config.voiceLang), dateStr, timeStr));
}

export function speakSet(bossId, nextRespawnTime, BOSSES_DATA, trackerId = 'main') {
  if (trackerId !== 'main') return;
  const boss = BOSSES_DATA.find(b => b.id === bossId);
  if (!boss) return;
  const [dateStr, timeStr] = buildSpawnStrings(nextRespawnTime);
  const fn = TTS_SET[config.voiceLang] || TTS_SET.en;
  speak(fn(bossNameFn(bossId, config.voiceLang), dateStr, timeStr));
}

export function speakMissed(bossId, nextRespawnTime, BOSSES_DATA, trackerId = 'main') {
  if (trackerId !== 'main') return;
  const boss = BOSSES_DATA.find(b => b.id === bossId);
  if (!boss) return;
  const [dateStr, timeStr] = buildSpawnStrings(nextRespawnTime);
  const fn = TTS_MISSED[config.voiceLang] || TTS_MISSED.en;
  speak(fn(bossNameFn(bossId, config.voiceLang), dateStr, timeStr));
}

export function speakFromNotifLoop(bossName, minutesLeft, trackerId = 'main') {
  if (trackerId !== 'main') return;
  const ttsFn = TTS_SPAWN_IN[config.voiceLang] || TTS_SPAWN_IN.en;
  speak(ttsFn(bossName, minutesLeft));
}

export function speakSpawned(bossName, trackerId = 'main') {
  if (trackerId !== 'main') return;
  const spawnFn = TTS_SPAWNED[config.voiceLang] || TTS_SPAWNED.en;
  speak(spawnFn(bossName));
}

export function checkWorldBossTts(now) {
  try {
    const jstNow = new Date(now + TZ_OFFSET);
    let nextSpawn = null;
    for (const { hour, minute } of WORLD_BOSS_TIMES) {
      const s = Date.UTC(jstNow.getUTCFullYear(), jstNow.getUTCMonth(), jstNow.getUTCDate(), hour, minute) - TZ_OFFSET;
      let ts = s;
      if (ts < now - 300000) ts += 86400000;
      if (!nextSpawn || ts < nextSpawn) nextSpawn = ts;
    }
    if (nextSpawn) {
      const remainingMs = nextSpawn - now;
      const d = new Date(nextSpawn + TZ_OFFSET);
      const spawnKey = `${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}_${String(d.getUTCHours()).padStart(2, '0')}${String(d.getUTCMinutes()).padStart(2, '0')}`;
      if (remainingMs > 0 && remainingMs <= 5 * 60 * 1000) {
        const minutesLeft = Math.ceil(remainingMs / 60000);
        const spokeKey = `${spawnKey}_${minutesLeft}`;
        if (!ttsWorldBossMinutes.has(spokeKey)) {
          ttsWorldBossMinutes.set(spokeKey, true);
          const fn = TTS_WORLD_BOSS_IN[config.voiceLang] || TTS_WORLD_BOSS_IN.en;
          speak(fn(minutesLeft));
        }
      }
      if (remainingMs <= 0 && remainingMs > -300000 && !sentWorldBossSpawned.has(spawnKey)) {
        sentWorldBossSpawned.add(spawnKey);
        speak(TTS_WORLD_BOSS_SPAWNED[config.voiceLang] || TTS_WORLD_BOSS_SPAWNED.en);
      }
    }
  } catch (e) { console.error('[VOICE] World boss TTS check error:', e); }
}

export function cleanupWorldBoss() {
  const jstNow = new Date(Date.now() + TZ_OFFSET);
  const todayStr = `${String(jstNow.getUTCMonth() + 1).padStart(2, '0')}${String(jstNow.getUTCDate()).padStart(2, '0')}`;
  for (const key of sentWorldBossSpawned) {
    if (!key.startsWith(todayStr)) sentWorldBossSpawned.delete(key);
  }
  ttsWorldBossMinutes.clear();
}
