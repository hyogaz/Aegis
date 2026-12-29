'use strict';
// Ultron na call — entra SOZINHO quando Hyoga ou mimas entram numa
// call (voiceStateUpdate + scan no startup), escuta os dois e fala
// as respostas da IA. Menção no chat também chama, mas não é o
// único caminho: depender dela era o bug "não entra na call".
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
const CREATOR_NAMES = new Map([['1524775374809202819', 'Hyoga'], ['1509917907822317702', 'mimas']]);
// Após "sai da call" manual, não reentra sozinho por X min (padrão 10).
const noAutoJoinUntil = new Map(); // guildId -> timestamp
function autoJoinCooldownMs(deps = {}) {
    const env = deps.env || process.env;
    const min = Number(env.ULTRON_AUTOJOIN_COOLDOWN_MIN);
    return (Number.isFinite(min) && min >= 0 ? min : 10) * 60 * 1000;
}
function logV(deps, ...a) { (deps.log || console.log)('[ULTRON-VOZ]', ...a); }
function logVE(deps, ...a) { (deps.logError || console.error)('[ULTRON-VOZ]', ...a); }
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
                // Voz ao vivo pede 'low' (primeiro áudio rápido);
                // chat/menção fica no 'balanced' de sempre.
                latency: deps.latency || env.FISH_LATENCY || 'balanced'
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

function missingPermissions(guild, channel) {
    try {
        const me = guild?.members?.me;
        const perms = channel?.permissionsFor?.(me);
        if (!perms) return [];
        const has = name => typeof perms.has === 'function'
            ? perms.has(name) : !!perms[name];
        return ['ViewChannel', 'Connect', 'Speak'].filter(n => !has(n));
    } catch { return []; }
}

function creatorsInChannel(guild, channelId) {
    const found = [];
    const states = guild?.voiceStates?.cache;
    if (states?.values) {
        for (const st of states.values()) {
            const id = String(st.id || st.member?.id || '');
            if (st.channelId === channelId && CREATOR_IDS.has(id)) found.push(id);
        }
        if (found.length) return found;
    }
    const channel = guild?.channels?.cache?.get?.(channelId);
    const members = channel?.members;
    if (members?.values) {
        for (const m of members.values()) {
            if (CREATOR_IDS.has(String(m.id))) found.push(String(m.id));
        }
    }
    return found;
}

// (Re)inicia a escuta do zero na conexão atual: para a assinatura
// velha (streams mortos) e assina Hyoga/mimas de novo, logando.
function restartListening(guildId, session, deps = {}, context = {}) {
    const channelId = context.channel?.id || session.channelId;
    const present = context.guild && channelId
        ? creatorsInChannel(context.guild, channelId)
        : (session.presentCreatorIds || []);
    session.presentCreatorIds = present;
    try { session.stopListening?.(); } catch { /* assinatura velha já morta */ }
    session.listening = false;
    session.listeningConnection = null;
    try {
        return (deps.listen || require('./ultron-listen'))
            .startListening(guildId, session, { ...deps, presentCreatorIds: present });
    } catch (err) {
        logVE(deps, 'reiniciar escuta falhou:', err.message);
        return false;
    }
}

function watchConnection(guildId, connection, deps, context = {}) {
    if (!connection?.on) return;
    // Contexto sempre atualizado (canal pode mudar); listener é um só.
    connection.__ultronContext = { ...connection.__ultronContext, ...context, deps };
    if (connection.__ultronWatched) return;
    connection.__ultronWatched = true;
    connection.on('stateChange', (oldS, newS) => {
        const ctx = connection.__ultronContext || {};
        const d = ctx.deps || deps;
        logV(d, `conexão guild ${guildId}: ${oldS?.status} -> ${newS?.status}`);
        const session = sessions.get(guildId);
        if (!session || session.connection !== connection) return;
        if (newS?.status === 'ready') {
            // Reconexão (disconnected -> ready) NÃO chamava
            // startListening: ele voltava pra call surdo, sem log de
            // escuta. Toda conexão ready (re)assina Hyoga/mimas.
            logV(d, `conexão ready guild ${guildId} — (re)iniciando escuta`);
            restartListening(guildId, session, d, ctx);
        } else if (['disconnected', 'destroyed'].includes(newS?.status)) {
            logV(d, `conexão ${newS.status} guild ${guildId} — escuta suspensa até o próximo ready`);
            try { session.stopListening?.(); } catch { /* ok */ }
        }
    });
    connection.on('error', err =>
        logVE(connection.__ultronContext?.deps || deps,
            `erro de conexão guild ${guildId}:`, err.message));
}

// Entrada de verdade num canal. SEMPRE chama joinVoiceChannel com
// selfDeaf:false/selfMute:false — inclusive quando já existe conexão
// da música: reaproveitar a conexão dela do jeito que estava era o
// bug duplo (music.js entra selfDeaf:true = surdo pra escuta, e em
// outro canal ele nem aparecia na call do criador). O
// @discordjs/voice reusa o objeto de conexão da guild e manda o novo
// voice state (move de canal + tira o deaf), então a música segue
// na mesma conexão, agora audível.
async function joinChannel({ guild, channel, textChannel, reason = 'manual' }, deps = {}) {
    if (!guild || !channel) return { ok: false, error: 'sem guild/canal de voz' };
    const guildId = guild.id;
    if (reason === 'auto') {
        const until = noAutoJoinUntil.get(guildId) || 0;
        if (Date.now() < until) {
            logV(deps, `auto-join segurado até ${new Date(until).toISOString()} (mandaram sair) guild ${guildId}`);
            return { ok: false, error: 'cooldown', cooldownUntil: until };
        }
    } else {
        noAutoJoinUntil.delete(guildId); // chamada explícita limpa o cooldown
    }
    const missing = missingPermissions(guild, channel);
    if (missing.length) {
        logVE(deps, `sem permissão no canal ${channel.name || channel.id} (${channel.id}): falta ${missing.join(', ')} — confira as permissões do cargo do Ultron nesse canal`);
        return { ok: false, error: `Sem permissão (${missing.join(', ')}) nesse canal. Confira o cargo do Ultron nele, criador.` };
    }
    const voice = deps.voice || require('@discordjs/voice');
    const session = getSession(guildId, deps);
    const musicQueue = deps.music?.getQueue?.(guildId);
    const dead = c => ['destroyed', 'disconnected'].includes(c?.state?.status);
    const current = session.connection && !dead(session.connection)
        ? session.connection : null;
    const currentChannelId = current?.joinConfig?.channelId;
    const deaf = current?.joinConfig?.selfDeaf || current?.joinConfig?.selfMute;
    if (textChannel) session.textChannel = textChannel;
    session.channelId = channel.id;

    if (current && currentChannelId === channel.id && !deaf) {
        logV(deps, `já estou no canal ${channel.name || channel.id} ouvindo (motivo: ${reason})`);
    } else {
        logV(deps, `entrando no canal ${channel.name || channel.id} (${channel.id}) guild ${guildId} motivo=${reason}` +
            (current ? ` (estava em ${currentChannelId || '?'}, selfDeaf=${!!current.joinConfig?.selfDeaf})` : '') +
            (musicQueue?.connection ? ` (conexão da música em ${musicQueue.voiceChannelId || musicQueue.connection.joinConfig?.channelId || '?'}, selfDeaf=${!!musicQueue.connection.joinConfig?.selfDeaf})` : ''));
        if (current && dead(current)) { try { session.stopListening?.(); } catch { /* ok */ } }
        let connection;
        try {
            connection = voice.joinVoiceChannel({
                channelId: channel.id,
                guildId,
                adapterCreator: guild.voiceAdapterCreator,
                selfDeaf: false, selfMute: false
            });
        } catch (err) {
            logVE(deps, `joinVoiceChannel falhou no canal ${channel.id}:`, err.message);
            return { ok: false, error: `Não consegui entrar na call: ${err.message}` };
        }
        session.connection = connection;
        // Compartilhada com a música: sair da call não pode derrubar a música.
        session.ownConnection = !(musicQueue?.connection && musicQueue.connection === connection);
        if (musicQueue && musicQueue.connection === connection) {
            musicQueue.voiceChannelId = channel.id;
            if (musicQueue.player && !session.speaking) {
                try { connection.subscribe(musicQueue.player); } catch { /* ok */ }
            }
        }
        watchConnection(guildId, connection, deps, { guild, channel });
        if (voice.entersState && voice.VoiceConnectionStatus?.Ready &&
            connection.state?.status && connection.state.status !== 'ready') {
            try {
                await voice.entersState(connection,
                    voice.VoiceConnectionStatus.Ready, deps.joinTimeoutMs || 15000);
                logV(deps, `conexão pronta (ready) no canal ${channel.id}`);
            } catch (err) {
                logVE(deps, `conexão não ficou ready em ${deps.joinTimeoutMs || 15000}ms no canal ${channel.id} (status=${connection.state?.status}):`, err.message);
                return { ok: false, error: 'Entrei mas a conexão de voz não ficou pronta. Confira permissões Connect/Speak do canal.' };
            }
        }
    }
    if (session.connection) {
        watchConnection(guildId, session.connection, deps, { guild, channel });
    }
    const present = creatorsInChannel(guild, channel.id);
    session.presentCreatorIds = present;
    if (session.listening && session.listeningConnection === session.connection) {
        // O ready da conexão já (re)assinou via watchConnection.
        logV(deps, `escuta já ativa guild ${guildId} — assinando Hyoga e mimas`);
    } else {
        try {
            (deps.listen || require('./ultron-listen'))
                .startListening(guildId, session, { ...deps, presentCreatorIds: present });
        } catch (err) { console.error('[ULTRON-ESCUTA]', err.message); }
    }
    logV(deps, `na call ${channel.name || channel.id}, ouvindo: ${present.map(id => CREATOR_NAMES.get(id)).join(', ') || 'aguardando criador'}`);
    return { ok: true, channel, session };
}

async function joinCreatorCall(message, deps = {}) {
    const voiceChannel = message.member?.voice?.channel;
    if (!voiceChannel) return { ok: false, error: 'Você não está em nenhuma call, criador. Entre primeiro que eu vou junto.' };
    return joinChannel({
        guild: message.guild, channel: voiceChannel,
        textChannel: message.channel, reason: 'manual'
    }, deps);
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
        // Prefetch: sintetiza a próxima frase ENQUANTO a atual toca.
        // Sem isso, cada frase pagava o TTS inteiro em silêncio entre
        // uma e outra — era metade da demora percebida.
        let prefetched = null;
        const startSynth = (text) => synthesize(text, deps)
            .then(stream => ({ stream }), error => ({ error }));
        while (session.queue.length && generation === (session.speakGeneration || 0)) {
            const next = session.queue.shift();
            const current = prefetched && prefetched.text === next
                ? prefetched.promise : startSynth(next);
            prefetched = null;
            if (session.queue.length) {
                const upcoming = session.queue[0];
                prefetched = { text: upcoming, promise: startSynth(upcoming) };
            }
            const { stream, error } = await current;
            if (error) throw error;
            if (generation !== (session.speakGeneration || 0)) break; // calaram ele
            session.lastSpokenText = String(next);
            session.lastSpokenAt = Date.now();
            try { deps.onSpeakStart?.(next); } catch { /* log não derruba a fala */ }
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

function leaveCall(guildId, deps = {}, opts = {}) {
    if (opts.manual || deps.manual) {
        noAutoJoinUntil.set(guildId, Date.now() + autoJoinCooldownMs(deps));
        logV(deps, `saída manual guild ${guildId}: sem auto-join por ${autoJoinCooldownMs(deps) / 60000} min`);
    }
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
        leaveCall(message.guild.id, deps, { manual: true });
        await message.reply('Saindo, criador. Me chama quando quiser companhia de novo.').catch(() => {});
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
        ? 'Cheguei, criador. Que bom estar aqui com você. Bora conversar?'
        : replyText;
    if (spoken) {
        const result = await speak(message.guild.id, spoken, deps);
        if (!result.ok) {
            await message.reply('Minha voz falhou nesta máquina. A resposta está no texto, acima.').catch(() => {});
        }
    }
    return true;
}

// Auto-join: criador entrou/mudou de call -> Ultron vai junto.
// Criadores saíram todos -> ele sai (sem cooldown; cooldown é só
// quando mandam ele sair). Scan no startup cobre quem já estava
// em call quando o bot ligou.
async function handleVoiceStateUpdate(client, oldState, newState, deps = {}) {
    const guild = newState?.guild || oldState?.guild;
    const guildId = guild?.id;
    if (!guildId) return { ok: false };
    const userId = String(newState?.id || newState?.member?.id ||
        oldState?.id || oldState?.member?.id || '');
    const session = sessions.get(guildId);

    if (client?.user?.id && userId === String(client.user.id)) {
        if (!newState?.channelId && session?.connection) {
            logV(deps, `fui desconectado da call guild ${guildId}, limpando sessão`);
            try { session.stopListening?.(); } catch { /* ok */ }
            sessions.delete(guildId);
        } else if (newState?.channelId && session) {
            session.channelId = newState.channelId;
            // Música entrando depois (music.js selfDeaf:true) ensurdece
            // a conexão compartilhada: re-join tira o deaf na hora.
            if ((newState.selfDeaf || newState.selfMute) && session.connection) {
                const channel = newState.channel ||
                    guild.channels?.cache?.get?.(newState.channelId);
                if (channel) {
                    logV(deps, 'fiquei selfDeaf/selfMute (música?) — reentrando ouvindo');
                    return joinChannel({ guild, channel, reason: 'manual' }, deps);
                }
            }
        }
        return { ok: true, self: true };
    }
    if (!CREATOR_IDS.has(userId)) return { ok: false, ignored: 'nao-criador' };
    const name = CREATOR_NAMES.get(userId);

    if (newState?.channelId && newState.channelId !== oldState?.channelId) {
        const channel = newState.channel ||
            guild.channels?.cache?.get?.(newState.channelId);
        logV(deps, `${name} entrou na call ${channel?.name || newState.channelId} — indo junto`);
        if (!channel) {
            logVE(deps, `canal ${newState.channelId} não está no cache, não consigo entrar`);
            return { ok: false, error: 'canal fora do cache' };
        }
        return joinChannel({ guild, channel, reason: 'auto' }, deps);
    }
    if (!newState?.channelId || newState.channelId !== session?.channelId) {
        // Criador saiu (ou foi pra outra call sem o Ultron): se não
        // sobrou criador na call dele, ele sai também.
        if (session?.connection && session.channelId) {
            const remaining = creatorsInChannel(guild, session.channelId)
                .filter(id => id !== userId || newState?.channelId === session.channelId);
            if (!remaining.length) {
                logV(deps, `${name} saiu e não sobrou criador na call — saindo junto`);
                leaveCall(guildId, deps);
                return { ok: true, left: true };
            }
            session.presentCreatorIds = remaining;
        }
    }
    return { ok: true };
}

async function scanGuildsForCreators(client, deps = {}) {
    const results = [];
    const guilds = client?.guilds?.cache?.values?.() || [];
    for (const guild of guilds) {
        const states = guild.voiceStates?.cache?.values?.() || [];
        for (const st of states) {
            const id = String(st.id || st.member?.id || '');
            if (!CREATOR_IDS.has(id) || !st.channelId) continue;
            const channel = st.channel || guild.channels?.cache?.get?.(st.channelId);
            if (!channel) continue;
            logV(deps, `startup: ${CREATOR_NAMES.get(id)} já está na call ${channel.name || st.channelId} (guild ${guild.id}) — entrando`);
            results.push(await joinChannel({ guild, channel, reason: 'auto' }, deps));
            break; // um join por guild basta
        }
    }
    return results;
}

function registerUltronVoice(client, deps = {}) {
    client.on('voiceStateUpdate', (oldState, newState) => {
        handleVoiceStateUpdate(client, oldState, newState, deps)
            .catch(err => logVE(deps, 'voiceStateUpdate falhou:', err.message));
    });
    const scan = () => scanGuildsForCreators(client, deps)
        .catch(err => logVE(deps, 'scan de startup falhou:', err.message));
    if (typeof client.once === 'function') client.once('clientReady', scan);
    if (client.isReady?.()) scan();
    return { scan };
}

module.exports = {
    CREATOR_IDS, CREATOR_NAMES, voiceIntent, synthesize, synthesizeFish,
    joinChannel, joinCreatorCall, speak, stopSpeaking, getSession, leaveCall,
    maybeSpeakReply, registerUltronVoice, handleVoiceStateUpdate,
    scanGuildsForCreators, creatorsInChannel, missingPermissions,
    watchConnection, restartListening,
    _sessions: sessions, _noAutoJoinUntil: noAutoJoinUntil
};
