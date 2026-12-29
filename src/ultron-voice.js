'use strict';
// Ultron na call — fatia mínima: entra na call do criador e FALA a
// resposta da IA (TTS) ao ser mencionado no chat. Escuta (STT) é a
// próxima rodada; aqui ele não finge ouvir ninguém.
//
// TTS principal: Fish Audio (voz do Senhor) se FISH_API_KEY +
// FISH_VOICE_ID estiverem no env; sem chave ou em erro, cai pro
// Microsoft Edge TTS (msedge-tts, grátis, pt-BR-AntonioNeural pitch
// -25%). Chave só por env, nunca logada. Se tudo cair, responde só
// no texto e avisa — nunca trava o bot.
//
// Música: reaproveita a conexão de voz do music.js (Discord só permite
// uma por servidor). Se houver música tocando, pausa (ducking), fala,
// e retoma. Rank/logs não são tocados.

const { PassThrough, Readable } = require('node:stream');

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

async function synthesizeFish(clean, deps = {}) {
    const env = deps.env || process.env;
    const fetchFn = deps.fetch || globalThis.fetch;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), deps.timeoutMs || 30000);
    try {
        const res = await fetchFn('https://api.fish.audio/v1/tts', {
            method: 'POST',
            signal: controller.signal,
            headers: {
                Authorization: `Bearer ${env.FISH_API_KEY}`,
                'Content-Type': 'application/json',
                model: env.FISH_MODEL || 's2.1-pro-free'
            },
            body: JSON.stringify({
                text: clean,
                reference_id: env.FISH_VOICE_ID,
                format: 'mp3',
                latency: 'balanced'
            })
        });
        if (!res.ok || !res.body) throw new Error(`Fish Audio ${res.status}`);
        return Readable.fromWeb(res.body);
    } finally {
        clearTimeout(timer);
    }
}

async function synthesize(text, deps = {}) {
    const clean = String(text).replace(/[*_`#>]/g, '').slice(0, MAX_SPEAK_CHARS);
    if (deps.synthesize) return deps.synthesize(clean);
    const env = deps.env || process.env;
    if (env.FISH_API_KEY && env.FISH_VOICE_ID) {
        try {
            return await synthesizeFish(clean, deps);
        } catch {
            // Fish caiu/sem crédito: Edge assume, sem expor a chave.
            if (deps.edgeSynthesize) return deps.edgeSynthesize(clean);
        }
    }
    if (deps.edgeSynthesize) return deps.edgeSynthesize(clean);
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
            queue: [], speaking: false, speakGeneration: 0,
            lastSpokenText: '', lastSpokenAt: 0, listenPaused: false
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
    const dead = c => ['destroyed', 'disconnected'].includes(c?.state?.status);
    if (musicQueue?.connection && !dead(musicQueue.connection)) {
        session.connection = musicQueue.connection; // mesma conexão da música
        session.ownConnection = false;
    } else if (!session.connection || dead(session.connection)) {
        // Conexão velha morta (reconexão/queda): descarta e entra de novo,
        // senão a escuta fica assinada num receiver que não existe mais.
        try { session.stopListening?.(); } catch { /* ok */ }
        session.connection = null;
        session.connection = voice.joinVoiceChannel({
            channelId: voiceChannel.id,
            guildId: message.guild.id,
            adapterCreator: message.guild.voiceAdapterCreator,
            selfDeaf: false, selfMute: false
        });
        session.ownConnection = true;
    }
    if (message.channel) session.textChannel = message.channel;
    // Escuta livre só dos criadores (ultron-listen). Falha aqui não
    // impede ele de falar.
    try {
        (deps.listen || require('./ultron-listen'))
            .startListening(message.guild.id, session, deps);
    } catch (err) { console.error('[ULTRON-ESCUTA]', err.message); }
    return { ok: true, channel: voiceChannel, session };
}

// Interrompe a fala atual e limpa a fila ("cala a boca" por voz).
// Geração nova invalida o loop antigo: ele não retoma música nem
// apaga o estado de uma fala nova que comece logo depois.
function stopSpeaking(guildId) {
    const session = sessions.get(guildId);
    if (!session) return { ok: false };
    session.speakGeneration = (session.speakGeneration || 0) + 1;
    session.queue.length = 0;
    const wasSpeaking = session.speaking;
    session.speaking = false;
    try { session.player.stop(true); } catch { /* já parado */ }
    console.log(`[ULTRON-VOZ] fala interrompida (guild ${guildId}, estava falando: ${wasSpeaking})`);
    return { ok: true, wasSpeaking };
}

async function speak(guildId, text, deps = {}) {
    const session = sessions.get(guildId);
    if (!session?.connection) return { ok: false, error: 'sem conexão de voz' };
    session.queue.push(text);
    if (session.speaking) return { ok: true, queued: true };
    session.speaking = true;
    const generation = session.speakGeneration || 0;
    const voice = deps.voice || require('@discordjs/voice');
    const musicQueue = deps.music?.getQueue?.(guildId);
    const musicWasPlaying = !!(musicQueue?.current && !musicQueue.paused);
    try {
        if (musicWasPlaying) deps.music.pause(guildId); // ducking
        session.connection.subscribe(session.player);
        while (session.queue.length && generation === (session.speakGeneration || 0)) {
            const next = session.queue.shift();
            const stream = await synthesize(next, deps);
            if (generation !== (session.speakGeneration || 0)) break; // calaram ele
            session.lastSpokenText = String(next);
            session.lastSpokenAt = Date.now();
            const resource = voice.createAudioResource(stream, { inputType: voice.StreamType.Arbitrary });
            // Timeout por fala: player que nunca fica Idle (stream TTS
            // travado) não pode prender speaking=true e matar a escuta.
            const timeoutMs = deps.speakTimeoutMs ||
                Math.min(90000, 15000 + String(next).length * 150);
            await new Promise((resolve, reject) => {
                const timer = setTimeout(() => {
                    cleanup();
                    try { session.player.stop(true); } catch { /* ok */ }
                    reject(new Error(`timeout de fala (${timeoutMs}ms)`));
                }, timeoutMs);
                const done = () => { cleanup(); resolve(); };
                const fail = err => { cleanup(); reject(err); };
                const cleanup = () => {
                    clearTimeout(timer);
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
        session.queue.length = 0; // erro não deixa fila órfã pra próxima fala
        console.error('[ULTRON-VOZ] TTS/fala falhou:', err.message);
        return { ok: false, error: `TTS falhou: ${err.message}` };
    } finally {
        if (generation === (session.speakGeneration || 0)) {
            session.speaking = false;
            if (musicQueue?.player && session.connection) {
                try { session.connection.subscribe(musicQueue.player); } catch { /* ok */ }
            }
            if (musicWasPlaying) deps.music.resume(guildId);
        }
    }
}

function leaveCall(guildId, deps = {}) {
    const session = sessions.get(guildId);
    if (!session) return { ok: false };
    session.queue.length = 0;
    session.speakGeneration = (session.speakGeneration || 0) + 1;
    session.speaking = false;
    try { session.stopListening?.(); } catch { /* ok */ }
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
    client.on('voiceStateUpdate', (oldState, newState) => {
        const guildId = oldState.guild?.id || newState?.guild?.id;
        const session = guildId && sessions.get(guildId);
        if (!session?.connection) return;
        const botChannelId = session.connection.joinConfig?.channelId;
        // Criador entrou (ou voltou) pra call onde o Ultron já está:
        // reassina a escuta — sem isso ele fica surdo pra quem chegou depois.
        if (newState?.channelId && newState.channelId === botChannelId &&
            CREATOR_IDS.has(String(newState.id || newState.member?.id))) {
            try {
                (deps.listen || require('./ultron-listen'))
                    .startListening(guildId, session, deps);
                console.log(`[ULTRON-ESCUTA] criador entrou na call, escuta (re)assinada (guild ${guildId})`);
            } catch (err) { console.error('[ULTRON-ESCUTA]', err.message); }
        }
        const channel = oldState.guild?.channels?.cache?.get(botChannelId);
        const humans = channel?.members?.filter(m => !m.user.bot).size ?? 0;
        if (humans === 0) leaveCall(guildId, deps); // sozinho, sai
    });
}

module.exports = {
    CREATOR_IDS, voiceIntent, synthesize, synthesizeFish, joinCreatorCall, speak,
    stopSpeaking, getSession, leaveCall, maybeSpeakReply, registerUltronVoice,
    _sessions: sessions
};
