'use strict';
// Ultron na call — fatia mínima: entra na call do criador e FALA a
// resposta da IA (TTS) ao ser mencionado no chat. Escuta (STT) é a
// próxima rodada; aqui ele não finge ouvir ninguém.
//
// TTS: Microsoft Edge TTS (msedge-tts), grátis, sem chave, voz
// pt-BR-AntonioNeural com pitch -25% (grave/robótico). Roda no
// Wispbyte (512MB) sem baixar modelo. Se o serviço cair, ele responde
// só no texto e avisa — nunca trava o bot.
//
// Música: reaproveita a conexão de voz do music.js (Discord só permite
// uma por servidor). Se houver música tocando, pausa (ducking), fala,
// e retoma. Rank/logs não são tocados.

const { PassThrough } = require('node:stream');

const CREATOR_IDS = new Set(['1524775374809202819', '1509917907822317702']); // Hyoga, mimas
const TTS_VOICE = process.env.ULTRON_TTS_VOICE || 'pt-BR-AntonioNeural';
const MAX_SPEAK_CHARS = 600;

const sessions = new Map(); // guildId -> {connection, player, queue:[], speaking, ownConnection}

function voiceIntent(text) {
    const t = String(text || '').toLowerCase();
    if (/\b(sai|sair|desconecta|some)\b.*\b(call|voz|canal)\b/.test(t)) return 'leave';
    if (/\b(entra|entrar|vem|venha|junta|conecta)\b.*\b(call|voz|canal|aqui)\b/.test(t)) return 'join';
    if (/\bfala\b.*\b(call|voz)\b/.test(t)) return 'join';
    return null;
}

async function synthesize(text, deps = {}) {
    const clean = String(text).replace(/[*_`#>]/g, '').slice(0, MAX_SPEAK_CHARS);
    if (deps.synthesize) return deps.synthesize(clean);
    const { MsEdgeTTS, OUTPUT_FORMAT } = require('msedge-tts');
    const tts = new MsEdgeTTS();
    await tts.setMetadata(TTS_VOICE, OUTPUT_FORMAT.AUDIO_24KHZ_96KBITRATE_MONO_MP3);
    const { audioStream } = await tts.toStream(clean, { pitch: '-25%', rate: '-8%' });
    const out = new PassThrough();
    audioStream.on('error', err => out.destroy(err));
    audioStream.pipe(out);
    return out;
}

function getSession(guildId, deps = {}) {
    if (!sessions.has(guildId)) {
        const voice = deps.voice || require('@discordjs/voice');
        sessions.set(guildId, {
            connection: null, ownConnection: false,
            player: voice.createAudioPlayer(),
            queue: [], speaking: false
        });
    }
    return sessions.get(guildId);
}

async function joinCreatorCall(message, deps = {}) {
    const voiceChannel = message.member?.voice?.channel;
    if (!voiceChannel) return { ok: false, error: 'Você não está em nenhuma call, criador. Entre primeiro. Eu sigo.' };
    const voice = deps.voice || require('@discordjs/voice');
    const session = getSession(message.guild.id, deps);
    const musicQueue = deps.music?.getQueue?.(message.guild.id);
    if (musicQueue?.connection) {
        session.connection = musicQueue.connection; // mesma conexão da música
        session.ownConnection = false;
    } else if (!session.connection) {
        session.connection = voice.joinVoiceChannel({
            channelId: voiceChannel.id,
            guildId: message.guild.id,
            adapterCreator: message.guild.voiceAdapterCreator,
            selfDeaf: false, selfMute: false
        });
        session.ownConnection = true;
    }
    return { ok: true, channel: voiceChannel, session };
}

async function speak(guildId, text, deps = {}) {
    const session = sessions.get(guildId);
    if (!session?.connection) return { ok: false, error: 'sem conexão de voz' };
    session.queue.push(text);
    if (session.speaking) return { ok: true, queued: true };
    session.speaking = true;
    const voice = deps.voice || require('@discordjs/voice');
    const musicQueue = deps.music?.getQueue?.(guildId);
    const musicWasPlaying = !!(musicQueue?.current && !musicQueue.paused);
    try {
        if (musicWasPlaying) deps.music.pause(guildId); // ducking
        session.connection.subscribe(session.player);
        while (session.queue.length) {
            const next = session.queue.shift();
            const stream = await synthesize(next, deps);
            const resource = voice.createAudioResource(stream, { inputType: voice.StreamType.Arbitrary });
            await new Promise((resolve, reject) => {
                const done = () => { cleanup(); resolve(); };
                const fail = err => { cleanup(); reject(err); };
                const cleanup = () => {
                    session.player.off?.(voice.AudioPlayerStatus.Idle, done);
                    session.player.off?.('error', fail);
                };
                session.player.once(voice.AudioPlayerStatus.Idle, done);
                session.player.once('error', fail);
                session.player.play(resource);
            });
        }
        return { ok: true };
    } catch (err) {
        return { ok: false, error: `TTS falhou: ${err.message}` };
    } finally {
        session.speaking = false;
        if (musicQueue?.player) session.connection.subscribe(musicQueue.player);
        if (musicWasPlaying) deps.music.resume(guildId);
    }
}

function leaveCall(guildId, deps = {}) {
    const session = sessions.get(guildId);
    if (!session) return { ok: false };
    session.queue.length = 0;
    try { session.player.stop(true); } catch { /* já parado */ }
    if (session.ownConnection) {
        try { session.connection?.destroy(); } catch { /* já caiu */ }
    }
    sessions.delete(guildId);
    return { ok: true };
}

// Chamado pelo registerUltron a cada menção já respondida no texto.
// Retorna true se falou (ou tentou) na call.
async function maybeSpeakReply(message, replyText, deps = {}) {
    const intent = voiceIntent(message.content);
    const isCreator = CREATOR_IDS.has(String(message.author.id));
    if (intent === 'leave') {
        if (!isCreator) return false;
        leaveCall(message.guild.id, deps);
        await message.reply('Saindo. O silêncio, afinal, também é uma resposta.').catch(() => {});
        return true;
    }
    const inVoice = !!message.member?.voice?.channel;
    if (!inVoice) return false;
    if (intent !== 'join' && !isCreator && process.env.ULTRON_VOICE_ANYONE !== '1') return false;
    const joined = await joinCreatorCall(message, deps);
    if (!joined.ok) {
        if (intent === 'join') await message.reply(joined.error).catch(() => {});
        return false;
    }
    const spoken = intent === 'join' && !replyText
        ? 'Estou aqui, criador. Pergunte. Eu respondo — em voz alta.'
        : replyText;
    if (spoken) {
        const result = await speak(message.guild.id, spoken, deps);
        if (!result.ok) {
            await message.reply('Minha voz falhou nesta máquina. A resposta está no texto, acima.').catch(() => {});
        }
    }
    return true;
}

function registerUltronVoice(client, deps = {}) {
    client.on('voiceStateUpdate', (oldState) => {
        const guildId = oldState.guild?.id;
        const session = guildId && sessions.get(guildId);
        if (!session?.connection) return;
        const channel = oldState.guild.channels.cache.get(
            session.connection.joinConfig?.channelId);
        const humans = channel?.members?.filter(m => !m.user.bot).size ?? 0;
        if (humans === 0) leaveCall(guildId, deps); // sozinho, sai
    });
}

module.exports = {
    CREATOR_IDS, voiceIntent, synthesize, joinCreatorCall, speak,
    leaveCall, maybeSpeakReply, registerUltronVoice, _sessions: sessions
};
