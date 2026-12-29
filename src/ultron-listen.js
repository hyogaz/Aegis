'use strict';
// Ultron escuta livre na call — SÓ os criadores (Hyoga e mimas).
// Quem falou é identificado pelo userId do stream de voz do Discord
// (receiver.subscribe por usuário): sem biometria, sem chute.
// Outros usuários nem são assinados — ignorados de verdade.
//
// Fluxo: opus 48kHz estéreo -> PCM mono 16kHz -> WAV -> STT ->
// IA (com o nome de quem falou) -> resposta falada via Fish/Edge
// (ultron-voice.speak) + texto no último canal de texto, se houver.
//
// STT principal: Fish Audio ASR (POST api.fish.audio/v1/asr,
// model: transcribe-2-pro, language pt-BR) com a FISH_API_KEY que
// já existe — a chave precisa do escopo stt:write no Fish; se não
// tiver (401/403) ou cair, tenta NVIDIA (integrate.api.nvidia.com
// /v1/audio/transcriptions, multipart) com a NVIDIA_API_KEY.
// Nenhuma chave é logada. Sem STT, ele avisa uma vez no texto e
// continua falando respostas de menção normalmente.
//
// Anti-eco: enquanto o Ultron fala (e 800ms depois), nada é
// transcrito. Fala curta (<0,4s) e transcrição vazia/ruído são
// descartadas. Fila serial: uma resposta por vez, sem sobrepor.

const CREATORS = new Map([
    ['1524775374809202819', 'Hyoga'],
    ['1509917907822317702', 'mimas']
]);
const SILENCE_MS = 1100;        // fim de fala
const MIN_AUDIO_MS = 400;       // abaixo disso é ruído/clique
const MAX_AUDIO_MS = 30000;     // teto por fala
const ECHO_COOLDOWN_MS = 800;

// PCM int16 mono 16kHz -> WAV (header RIFF simples)
function pcmToWav(pcm, sampleRate = 16000) {
    const header = Buffer.alloc(44);
    header.write('RIFF', 0); header.writeUInt32LE(36 + pcm.length, 4);
    header.write('WAVE', 8); header.write('fmt ', 12);
    header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20);
    header.writeUInt16LE(1, 22); header.writeUInt32LE(sampleRate, 24);
    header.writeUInt32LE(sampleRate * 2, 28); header.writeUInt16LE(2, 32);
    header.writeUInt16LE(16, 34); header.write('data', 36);
    header.writeUInt32LE(pcm.length, 40);
    return Buffer.concat([header, pcm]);
}

// Opus Discord: 48kHz estéreo int16. Downmix mono + média de 3
// amostras -> 16kHz mono, formato que Fish/NVIDIA aceitam bem.
function decodeOpusPackets(packets, deps = {}) {
    const OpusScript = deps.OpusScript || require('opusscript');
    const decoder = new OpusScript(48000, 2, OpusScript.Application.AUDIO);
    const chunks = [];
    let totalMs = 0;
    for (const packet of packets) {
        try {
            const pcm = decoder.decode(packet); // Buffer int16 estéreo
            const frames = pcm.length / 4;
            totalMs += frames / 48;
            const mono = Buffer.alloc(Math.floor(frames / 3) * 2);
            for (let i = 0, o = 0; i + 2 < frames; i += 3, o += 2) {
                let sum = 0;
                for (let k = 0; k < 3; k++) {
                    sum += pcm.readInt16LE((i + k) * 4) + pcm.readInt16LE((i + k) * 4 + 2);
                }
                mono.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(sum / 6))), o);
            }
            chunks.push(mono);
        } catch { /* pacote corrompido: pula */ }
        if (totalMs >= MAX_AUDIO_MS) break;
    }
    try { decoder.delete?.(); } catch { /* ok */ }
    return { pcm: Buffer.concat(chunks), durationMs: totalMs };
}

function cleanTranscript(raw) {
    if (!raw) return '';
    return String(raw)
        .replace(/<\|speaker:\d+\|>/g, ' ')
        .replace(/\[[^\]]{1,30}\]/g, ' ') // cues [laughter] etc.
        .replace(/\s+/g, ' ').trim();
}

async function transcribeFish(wav, deps = {}) {
    const env = deps.env || process.env;
    const fetchFn = deps.fetch || globalThis.fetch;
    const form = new FormData();
    form.append('audio', new Blob([wav], { type: 'audio/wav' }), 'fala.wav');
    form.append('language', 'pt-BR');
    form.append('ignore_timestamps', 'true');
    const res = await fetchFn('https://api.fish.audio/v1/asr', {
        method: 'POST',
        headers: {
            Authorization: `Bearer ${env.FISH_API_KEY}`,
            model: env.FISH_ASR_MODEL || 'transcribe-2-pro'
        },
        body: form
    });
    if (!res.ok) throw new Error(`Fish ASR ${res.status}`);
    const data = await res.json();
    return cleanTranscript(data?.text);
}

async function transcribeNvidia(wav, deps = {}) {
    const env = deps.env || process.env;
    const fetchFn = deps.fetch || globalThis.fetch;
    const form = new FormData();
    form.append('file', new Blob([wav], { type: 'audio/wav' }), 'fala.wav');
    form.append('language', 'pt-BR');
    if (env.NVIDIA_ASR_MODEL) form.append('model', env.NVIDIA_ASR_MODEL);
    const res = await fetchFn(
        `${env.NVIDIA_BASE_URL || 'https://integrate.api.nvidia.com/v1'}/audio/transcriptions`,
        { method: 'POST', headers: { Authorization: `Bearer ${env.NVIDIA_API_KEY}` }, body: form });
    if (!res.ok) throw new Error(`NVIDIA ASR ${res.status}`);
    const data = await res.json();
    return cleanTranscript(data?.text);
}

async function transcribe(wav, deps = {}) {
    const env = deps.env || process.env;
    const errors = [];
    if (env.FISH_API_KEY) {
        try { return { text: await transcribeFish(wav, deps), provider: 'fish' }; }
        catch (err) { errors.push(err.message); }
    }
    if (env.NVIDIA_API_KEY) {
        try { return { text: await transcribeNvidia(wav, deps), provider: 'nvidia' }; }
        catch (err) { errors.push(err.message); }
    }
    return { text: '', provider: null, errors };
}

// Núcleo testável: uma fala (pacotes opus de UM criador) vira
// transcrição -> IA -> fala + texto. Retorna o que aconteceu.
async function handleUtterance({ guildId, userId, packets, session, textChannel }, deps = {}) {
    const name = CREATORS.get(String(userId));
    if (!name) return { ok: false, ignored: 'nao-criador' };
    if (session?.speaking || (session?.echoUntil && Date.now() < session.echoUntil)) {
        return { ok: false, ignored: 'eco' };
    }
    const { pcm, durationMs } = (deps.decode || decodeOpusPackets)(packets, deps);
    if (durationMs < MIN_AUDIO_MS || !pcm.length) return { ok: false, ignored: 'curta' };
    const wav = pcmToWav(pcm);
    const stt = deps.transcribe
        ? await deps.transcribe(wav, deps)
        : await transcribe(wav, deps);
    if (!stt.text || stt.text.length < 2) {
        return { ok: false, ignored: 'sem-transcricao', errors: stt.errors || [] };
    }
    const ask = deps.ask || require('./ultron').askUltron;
    const result = await ask({
        userId, username: name,
        channelId: textChannel?.id || `voz:${guildId}`,
        text: stt.text
    }, { ...deps, skipRate: true });
    const reply = result.ok ? result.reply : result.error;
    if (textChannel && process.env.ULTRON_LISTEN_TEXT !== '0') {
        await textChannel.send(`🎙️ **${name}:** ${stt.text}\n🔴 **Ultron:** ${reply}`)
            .catch(() => {});
    }
    const speak = deps.speak || require('./ultron-voice').speak;
    if (session) session.echoUntil = Date.now() + ECHO_COOLDOWN_MS;
    const spoken = await speak(guildId, reply, deps);
    if (session) session.echoUntil = Date.now() + ECHO_COOLDOWN_MS;
    return { ok: true, name, transcript: stt.text, reply, provider: stt.provider, spoken };
}

// Assina os streams dos criadores na conexão atual. Chamado pelo
// ultron-voice ao entrar na call; para ao sair (stopListening).
function startListening(guildId, session, deps = {}) {
    const connection = session?.connection;
    if (!connection?.receiver || session.listening) return false;
    session.listening = true;
    session.listenQueue = Promise.resolve();
    const voice = deps.voice || require('@discordjs/voice');
    const receiver = connection.receiver;
    const onSpeaking = (userId) => {
        if (!CREATORS.has(String(userId))) return; // só Hyoga e mimas
        if (session.speaking) return;               // anti-eco
        const stream = receiver.subscribe(userId, {
            end: { behavior: voice.EndBehaviorType.AfterSilence, duration: SILENCE_MS }
        });
        const packets = [];
        stream.on('data', chunk => packets.push(chunk));
        stream.once('end', () => {
            // Fila serial: respostas nunca se sobrepõem.
            session.listenQueue = session.listenQueue.then(() =>
                handleUtterance({
                    guildId, userId, packets, session,
                    textChannel: session.textChannel
                }, deps).catch(err => console.error('[ULTRON-ESCUTA]', err.message))
            );
        });
    };
    receiver.speaking.on('start', onSpeaking);
    session.stopListening = () => {
        session.listening = false;
        receiver.speaking.off?.('start', onSpeaking);
    };
    return true;
}

module.exports = {
    CREATORS, pcmToWav, decodeOpusPackets, cleanTranscript,
    transcribeFish, transcribeNvidia, transcribe,
    handleUtterance, startListening
};
