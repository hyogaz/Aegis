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
// STT principal: LOCAL offline (ultron-stt-local: sherpa-onnx +
// Whisper tiny int8) — hospedado morreu ao vivo (NVCF 504, Fish
// 402). Reserva: NVIDIA Parakeet 1.1B RNNT Multilingual (pt-BR)
// hospedado no NVCF — NÃO é integrate.api.nvidia.com (esse é só LLM,
// /audio/transcriptions lá dá 404). Endpoint HTTP oficial:
// https://<function-id>.invocation.api.nvcf.nvidia.com/v1/audio/transcriptions
// multipart file + language=multi, Bearer NVIDIA_API_KEY (nvapi).
// Function ID público do modelo (build.nvidia.com/nvidia/
// parakeet-1_1b-rnnt-multilingual-asr/api); NVIDIA_ASR_FUNCTION_ID
// troca se a NVIDIA rotacionar. Reserva: Fish Audio ASR — ao vivo
// deu 402 (sem crédito/escopo stt), então tem circuit breaker:
// 401/402/403 pula o Fish por 30min. Nenhuma chave é logada;
// corpo de erro vai pro log truncado pra diagnosticar.
//
// NVCF tem cold start: a 1ª fala estourou 30s ao vivo acordando a
// função. Timeout STT é 90s, timeout/5xx tem retry 1x, e ao entrar
// na call um warmup em background (silêncio 0,5s) acorda a função
// antes da primeira fala real, sem bloquear a escuta.
//
// Comandos falados dos criadores: "sai da call", "cala a boca/para de
// falar" (interrompe na hora), "fica quieto/silêncio" (pausa até
// "pode falar"). Anti-eco só descarta a própria voz voltando pelo
// microfone; falar por cima dele NÃO é descartado — comando obedece.
// Um stream por criador, listeners removidos ao fim de cada fala.

const CREATORS = new Map([
    ['1524775374809202819', 'Hyoga'],
    ['1509917907822317702', 'mimas']
]);
const SILENCE_MS = 600;         // fim de fala (era 1100: 0,5s de
                                // silêncio puro em toda resposta)
function silenceMs(deps = {}) {
    const env = deps.env || process.env;
    const v = Number(deps.silenceMs ?? env.ULTRON_SILENCE_MS);
    return Number.isFinite(v) && v >= 250 && v <= 2000 ? v : SILENCE_MS;
}
const MIN_AUDIO_MS = 400;       // abaixo disso é ruído/clique
const MAX_AUDIO_MS = 30000;     // teto por fala
const ECHO_COOLDOWN_MS = 800;
const STT_TIMEOUT_MS = 90000;   // NVCF cold start passa de 30s
const STT_RETRY_DELAY_MS = 1000;
const STT_WARMUP_COOLDOWN_MS = 5 * 60 * 1000;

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

// Alucinações clássicas do Whisper em silêncio/ruído/música e
// falas sem conteúdo: nunca viram pergunta pra IA.
const HALLUCINATION_PHRASES = [
    /\bmerci\b/gi,
    /\bobrigad[oa] por assistir\b/gi,
    /\bthanks? (you )?for watching\b/gi,
    /\blegendas? (por|de|by)\b.*$/gi,
    /\bsubtitles? by\b.*$/gi,
    /\btranscri[çc][ãa]o (feita )?por\b.*$/gi,
    /\bamara\.org\b/gi,
    /\b(som|m[úu]sica|risos|aplausos|sil[êe]ncio) de fundo\b/gi
];
const FILLER_ONLY = /^(uh+|hum+|ah+|eh+|oh+|hmm+|a+|e+|o+|é|tá|ta|né|ne|sim|não|nao)[\s.!?,]*$/i;

// Sherpa Whisper não aceita prompt/hotwords: nomes da casa são
// corrigidos depois. Variantes observadas ao vivo/no lab + distância
// de edição 1 pra tokens longos. Só nomes conhecidos, nada genérico.
const NAME_VARIANTS = new Map(Object.entries({
    utou: 'Ultron', oton: 'Ultron', ultran: 'Ultron', utron: 'Ultron',
    outron: 'Ultron', ultron: 'Ultron',
    ioga: 'Hyoga', yoga: 'Hyoga', hioga: 'Hyoga', rioga: 'Hyoga', hyoga: 'Hyoga',
    mimos: 'mimas', memos: 'mimas', mima: 'mimas', mimas: 'mimas',
    catedal: 'Catedral', catedrale: 'Cattedrale', catedrau: 'Catedral',
    terrari: 'Terraria', teraria: 'Terraria', terraria: 'Terraria'
}));
const NAME_CANONICAL = ['ultron', 'hyoga', 'mimas', 'terraria', 'catedral'];

function editDistance1(a, b) {
    if (Math.abs(a.length - b.length) > 1) return false;
    let i = 0, j = 0, edits = 0;
    while (i < a.length && j < b.length) {
        if (a[i] === b[j]) { i++; j++; continue; }
        if (++edits > 1) return false;
        if (a.length > b.length) i++;
        else if (b.length > a.length) j++;
        else { i++; j++; }
    }
    return edits + (a.length - i) + (b.length - j) <= 1;
}

function correctNames(text) {
    let out = text
        .replace(/\bo t[ôo]n\b/gi, 'Ultron')
        .replace(/\bsai daquela hora\b/gi, 'sai da call agora')
        .replace(/\b(na|da|pra|para) calco\b/gi, '$1 call')
        .replace(/\b(na|da) cala\b/gi, '$1 call');
    out = out.replace(/[\p{L}]+/gu, (word) => {
        const lower = word.toLowerCase()
            .normalize('NFD').replace(/[̀-ͯ]/g, '');
        if (NAME_VARIANTS.has(lower)) return NAME_VARIANTS.get(lower);
        if (lower.length >= 5) {
            const hit = NAME_CANONICAL.find(n => editDistance1(lower, n));
            if (hit) return hit === 'mimas' ? 'mimas'
                : hit[0].toUpperCase() + hit.slice(1);
        }
        return word;
    });
    return out;
}

function cleanTranscript(raw) {
    if (!raw) return '';
    let text = String(raw)
        .replace(/<\|speaker:\d+\|>/g, ' ')
        .replace(/\[[^\]]{1,30}\]/g, ' ') // cues [música] [laughter] etc.
        .replace(/\([^)]{1,30}\)/g, ' ')
        .replace(/[♪♫🎵🎶]+/g, ' ');
    for (const phrase of HALLUCINATION_PHRASES) text = text.replace(phrase, ' ');
    text = text.replace(/\s+/g, ' ').trim()
        .replace(/^[\s.!?,;:…-]+|[\s,;:…-]+$/g, '').trim();
    if (!text || FILLER_ONLY.test(text)) return '';
    // Loop de repetição do Whisper ("e aí e aí e aí..."): sem conteúdo.
    const words = text.toLowerCase().split(/\s+/);
    if (words.length >= 4 && new Set(words).size <= 2) return '';
    return correctNames(text);
}

// Corpo de erro truncado pro log, sem vazar chave.
async function errorDetail(res, secret) {
    try {
        let body = await res.text();
        if (secret) body = body.split(secret).join('[chave]');
        body = body.replace(/\s+/g, ' ').trim().slice(0, 300);
        return body ? `: ${body}` : '';
    } catch { return ''; }
}

// Timeout (AbortSignal.timeout -> TimeoutError) ou 5xx: vale retry 1x,
// a função NVCF já acordou durante a primeira tentativa. 4xx não.
function isRetryableSttError(err) {
    if (!err) return false;
    if (err.status >= 500) return true;
    return err.name === 'TimeoutError' || err.name === 'AbortError' ||
        err.code === 'ETIMEDOUT' || /timeout|timed out/i.test(err.message || '');
}

async function withSttRetry(label, attempt, deps = {}) {
    try {
        return await attempt();
    } catch (err) {
        if (!isRetryableSttError(err)) throw err;
        log(deps, `${label} falhou (${err.message}) — retry 1x`);
        const delay = deps.retryDelayMs ?? STT_RETRY_DELAY_MS;
        if (delay > 0) await new Promise(r => setTimeout(r, delay));
        return attempt();
    }
}

async function transcribeFish(wav, deps = {}) {
    const env = deps.env || process.env;
    const fetchFn = deps.fetch || globalThis.fetch;
    return withSttRetry('Fish ASR', async () => {
        const form = new FormData();
        form.append('audio', new Blob([wav], { type: 'audio/wav' }), 'fala.wav');
        form.append('language', 'pt-BR');
        form.append('ignore_timestamps', 'true');
        const res = await fetchFn('https://api.fish.audio/v1/asr', {
            method: 'POST', signal: AbortSignal.timeout(deps.timeoutMs || STT_TIMEOUT_MS),
            headers: {
                Authorization: `Bearer ${env.FISH_API_KEY}`,
                model: env.FISH_ASR_MODEL || 'transcribe-2-pro'
            },
            body: form
        });
        if (!res.ok) {
            const err = new Error(`Fish ASR ${res.status}${await errorDetail(res, env.FISH_API_KEY)}`);
            err.status = res.status;
            throw err;
        }
        const data = await res.json();
        return cleanTranscript(data?.text);
    }, deps);
}

// Parakeet 1.1B RNNT Multilingual: 25 idiomas incl. pt-BR, hospedado
// no NVCF. language=multi = detecção automática (perfil padrão);
// NVIDIA_ASR_LANGUAGE força outro código. model só vai se o dono
// definir NVIDIA_ASR_MODEL (identificador interno do NIM).
const NVIDIA_ASR_FUNCTION_ID = '71203149-d3b7-4460-8231-1be2543a1fca';
const NVIDIA_ASR_MODEL = 'nvidia/parakeet-1_1b-rnnt-multilingual-asr';

async function transcribeNvidia(wav, deps = {}) {
    const env = deps.env || process.env;
    const fetchFn = deps.fetch || globalThis.fetch;
    const functionId = env.NVIDIA_ASR_FUNCTION_ID || NVIDIA_ASR_FUNCTION_ID;
    const url = env.NVIDIA_ASR_URL ||
        `https://${functionId}.invocation.api.nvcf.nvidia.com/v1/audio/transcriptions`;
    // FormData novo por tentativa: retry não reusa body consumido.
    return withSttRetry('NVIDIA ASR', async () => {
        const form = new FormData();
        form.append('file', new Blob([wav], { type: 'audio/wav' }), 'fala.wav');
        form.append('language', env.NVIDIA_ASR_LANGUAGE || 'multi');
        if (env.NVIDIA_ASR_MODEL) form.append('model', env.NVIDIA_ASR_MODEL);
        const res = await fetchFn(url,
            { method: 'POST', signal: AbortSignal.timeout(deps.timeoutMs || STT_TIMEOUT_MS), headers: { Authorization: `Bearer ${env.NVIDIA_API_KEY}` }, body: form });
        if (!res.ok) {
            const err = new Error(`NVIDIA ASR ${res.status}${await errorDetail(res, env.NVIDIA_API_KEY)}`);
            err.status = res.status;
            throw err;
        }
        const data = await res.json();
        return cleanTranscript(data?.text);
    }, deps);
}

// Circuit breaker do Fish: 401/402/403 = sem crédito/escopo, insistir
// a cada fala só atrasa. Pula por 30min e vai direto NVIDIA.
const FISH_BREAKER_MS = 30 * 60 * 1000;
let fishBlockedUntil = 0;
function resetFishBreaker() { fishBlockedUntil = 0; }

async function transcribe(wav, deps = {}) {
    const env = deps.env || process.env;
    const now = deps.now ? deps.now() : Date.now();
    const errors = [];
    const timed = async (provider, fn) => {
        const t0 = Date.now();
        try {
            const raw = await fn();
            const durationMs = Date.now() - t0;
            const text = cleanTranscript(raw);
            log(deps, `transcrição ${provider} em ${durationMs}ms`);
            // Alucinação/sem conteúdo: não é falha do provedor, não
            // vale gastar nuvem nem chamar a IA com isso.
            if (raw && !text) return { text: '', provider, durationMs, filtered: true };
            return { text, provider, durationMs };
        } catch (err) {
            log(deps, `transcrição ${provider} falhou em ${Date.now() - t0}ms: ${err.message}`);
            throw err;
        }
    };
    if (env.ULTRON_STT_LOCAL !== '0') {
        try {
            const local = deps.localTranscribe ||
                ((w, d) => require('./ultron-stt-local').transcribeLocal(w, d));
            const text = await timed('local', () => local(wav, deps));
            if (text.text || text.filtered) return text;
            errors.push('STT local vazio');
        } catch (err) { errors.push(err.message); }
    }
    if (env.NVIDIA_API_KEY) {
        try { return await timed('nvidia', () => transcribeNvidia(wav, deps)); }
        catch (err) { errors.push(err.message); }
    }
    if (env.FISH_API_KEY && now >= fishBlockedUntil) {
        try { return await timed('fish', () => transcribeFish(wav, deps)); }
        catch (err) {
            errors.push(err.message);
            if ([401, 402, 403].includes(err.status)) {
                fishBlockedUntil = now + FISH_BREAKER_MS;
                errors.push('Fish ASR pausado por 30min (sem crédito/escopo)');
            }
        }
    } else if (env.FISH_API_KEY) {
        errors.push('Fish ASR pausado (circuit breaker)');
    }
    return { text: '', provider: null, errors };
}

// Warmup NVCF: silêncio 0,5s (16kHz mono int16 = 16000 bytes) só pra
// acordar a função antes da primeira fala real. Background, nunca
// bloqueia entrar na call nem a escuta; falha só loga. Cooldown por
// sessão pra reentrada rápida não disparar de novo.
function warmupStt(guildId, session, deps = {}) {
    const env = deps.env || process.env;
    if (env.ULTRON_STT_LOCAL !== '0' && !deps.warmupTranscribe) {
        // Warmup local: baixa modelo (1a vez) + carrega recognizer.
        const nowL = deps.now ? deps.now() : Date.now();
        if (session?.sttWarmupPromise) return session.sttWarmupPromise;
        if (session?.sttWarmupAt && nowL - session.sttWarmupAt < STT_WARMUP_COOLDOWN_MS) return null;
        if (session) session.sttWarmupAt = nowL;
        const warm = deps.warmupLocal ||
            ((d) => require('./ultron-stt-local').warmupLocal(d));
        const p = Promise.resolve().then(() => warm(deps))
            .finally(() => { if (session) session.sttWarmupPromise = null; });
        if (session) session.sttWarmupPromise = p;
        return p;
    }
    if (!env.NVIDIA_API_KEY && !deps.warmupTranscribe) return null;
    const now = deps.now ? deps.now() : Date.now();
    if (session) {
        if (session.sttWarmupPromise) return session.sttWarmupPromise;
        if (session.sttWarmupAt && now - session.sttWarmupAt < STT_WARMUP_COOLDOWN_MS) {
            log(deps, `warmup STT pulado (guild ${guildId}, função já aquecida há pouco)`);
            return null;
        }
        session.sttWarmupAt = now;
    }
    const silenceWav = pcmToWav(Buffer.alloc(16000));
    const run = deps.warmupTranscribe
        ? () => deps.warmupTranscribe(silenceWav, deps)
        : () => transcribeNvidia(silenceWav, deps);
    const t0 = Date.now();
    log(deps, `warmup STT disparado em background (guild ${guildId})`);
    const promise = (async () => run())()
        .then(() => log(deps, `warmup STT ok em ${Date.now() - t0}ms — função NVCF acordada`))
        .catch(err => log(deps,
            `warmup STT falhou em ${Date.now() - t0}ms: ${err.message} (primeira fala pode demorar)`))
        .finally(() => { if (session) session.sttWarmupPromise = null; });
    if (session) session.sttWarmupPromise = promise;
    return promise;
}

// --- Comandos falados dos criadores (sem /ultron) ---
function normalize(text) {
    return String(text || '').toLowerCase()
        .normalize('NFD').replace(/[̀-ͯ]/g, '')
        .replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
}

function voiceCommand(text) {
    const t = ` ${normalize(text)} `;
    if (/\b(pode falar|volta a falar|volte a falar|pode voltar a falar)\b/.test(t)) return 'resume';
    if (/\b(sai|sair|desconecta|some)\b.*\b(call|cala|calco|daquela|voz|canal)\b/.test(t)) return 'leave';
    if (/\b(sai|sair)\b.*\bdaqui\b/.test(t)) return 'leave';
    if (/\b(cala a boca|para de falar|pare de falar|para ai|chega de falar)\b/.test(t)) return 'stop';
    if (/\b(fica quieto|fique quieto|fica em silencio|silencio|quieto)\b/.test(t)) return 'quiet';
    return null;
}

// Eco do próprio Ultron voltando pelo microfone do criador: só descarta
// se a fala começou enquanto ele falava E o texto é quase o que ele disse.
// Comando nunca é eco. Antes, qualquer fala durante a resposta era
// jogada fora — inclusive "cala a boca". Era a desobediência.
function isEcho(transcript, session, startedWhileSpeaking) {
    if (!startedWhileSpeaking || !session?.lastSpokenText) return false;
    const words = s => new Set(normalize(s).split(' ').filter(w => w.length > 2));
    const heard = words(transcript); const said = words(session.lastSpokenText);
    if (!heard.size || !said.size) return false;
    let hit = 0;
    for (const w of heard) if (said.has(w)) hit++;
    return hit / heard.size >= 0.6;
}

function log(deps, ...args) { (deps.log || console.log)('[ULTRON-ESCUTA]', ...args); }
function logErr(deps, ...args) { (deps.logError || console.error)('[ULTRON-ESCUTA]', ...args); }

// Núcleo testável: uma fala (pacotes opus de UM criador) vira
// transcrição -> comando OU conversa -> fala + texto.
// Decode/STT/comando rodam fora da fila (comando interrompe na hora);
// só pergunta+resposta serializam, pra memória não embaralhar.
async function handleUtterance({ guildId, userId, packets, session, textChannel, startedWhileSpeaking }, deps = {}) {
    const name = CREATORS.get(String(userId));
    if (!name) return { ok: false, ignored: 'nao-criador' };
    session = session || {};
    const tStart = Date.now(); // fim do silêncio: relógio da resposta
    const silence = silenceMs(deps);
    let decoded;
    try {
        decoded = (deps.decode || decodeOpusPackets)(packets, deps);
    } catch (err) {
        logErr(deps, `erro decodificando fala de ${name}:`, err.message);
        return { ok: false, ignored: 'erro-decode', error: err.message };
    }
    const { pcm, durationMs } = decoded;
    if (durationMs < MIN_AUDIO_MS || !pcm.length) {
        log(deps, `fala curta de ${name} descartada (${Math.round(durationMs)}ms)`);
        return { ok: false, ignored: 'curta' };
    }
    const decodeMs = Date.now() - tStart;
    log(deps, `ouviu ${name} (${Math.round(durationMs)}ms de áudio)`);
    const wav = pcmToWav(pcm);
    let stt;
    try {
        stt = deps.transcribe ? await deps.transcribe(wav, deps) : await transcribe(wav, deps);
    } catch (err) {
        logErr(deps, `STT falhou pra fala de ${name}:`, err.message);
        return { ok: false, ignored: 'erro-stt', errors: [err.message] };
    }
    if (!stt.text || stt.text.length < 2) {
        if (stt.filtered) {
            log(deps, `fala de ${name} era alucinação/sem conteúdo — ignorada sem chamar a IA`);
            return { ok: false, ignored: 'alucinacao' };
        }
        logErr(deps, `sem transcrição da fala de ${name}`,
            (stt.errors || []).join('; ') || '(vazia)');
        return { ok: false, ignored: 'sem-transcricao', errors: stt.errors || [] };
    }
    log(deps, `${name} disse (${stt.provider || 'stt'}` +
        `${stt.durationMs != null ? `, transcrição em ${stt.durationMs}ms` : ''}): "${stt.text}"`);
    const speak = deps.speak || require('./ultron-voice').speak;
    const stopSpeaking = deps.stopSpeaking ||
        ((g) => require('./ultron-voice').stopSpeaking(g));
    const command = voiceCommand(stt.text);

    if (command === 'resume') {
        session.listenPaused = false;
        log(deps, `${name} liberou a fala — escuta retomada`);
        await speak(guildId, `Voltei, ${name}. Senti falta de conversar com você.`, { ...deps, latency: 'low' }).catch(() => {});
        return { ok: true, name, transcript: stt.text, command };
    }
    if (session.listenPaused) {
        log(deps, `pausado: fala de ${name} ignorada até "pode falar"`);
        return { ok: false, ignored: 'pausado', name, transcript: stt.text };
    }
    if (command === 'stop') {
        session.conversationGeneration = (session.conversationGeneration || 0) + 1;
        stopSpeaking(guildId);
        log(deps, `${name} mandou parar de falar — obedecido`);
        return { ok: true, name, transcript: stt.text, command };
    }
    if (command === 'quiet') {
        session.conversationGeneration = (session.conversationGeneration || 0) + 1;
        session.listenPaused = true;
        stopSpeaking(guildId);
        log(deps, `${name} mandou ficar quieto — escuta pausada até "pode falar"`);
        if (textChannel) await textChannel.send(
            `🔇 Beleza, ${name}, fico quietinho. Diga "pode falar" e eu volto.`).catch(() => {});
        return { ok: true, name, transcript: stt.text, command };
    }
    if (command === 'leave') {
        session.conversationGeneration = (session.conversationGeneration || 0) + 1;
        log(deps, `${name} mandou sair da call — obedecido`);
        await speak(guildId, `Saindo, ${name}. Foi bom conversar. Me chama quando quiser.`, { ...deps, latency: 'low' })
            .catch(() => {});
        const leave = deps.leaveCall || ((g) => require('./ultron-voice').leaveCall(g, deps, { manual: true }));
        leave(guildId, { manual: true });
        return { ok: true, name, transcript: stt.text, command };
    }
    if (isEcho(stt.text, session, startedWhileSpeaking)) {
        log(deps, `eco da própria voz descartado ("${stt.text}")`);
        return { ok: false, ignored: 'eco', name, transcript: stt.text };
    }

    const generation = session.conversationGeneration || 0;
    const converse = async () => {
        const ask = deps.ask || require('./ultron').askUltron;
        const tAsk = Date.now();
        let firstSentenceAt = null;
        let firstAudioAt = null;
        let sentencesSpoken = 0;
        const speakPromises = [];
        const speakOpts = {
            ...deps, latency: deps.latency || 'low',
            onSpeakStart: () => {
                if (!firstAudioAt) firstAudioAt = Date.now();
                deps.onSpeakStart?.();
            }
        };
        const cancelled = () =>
            generation !== (session.conversationGeneration || 0) || session.listenPaused;
        // Streaming da IA: cada frase completa já vai pro TTS/fala
        // enquanto o resto gera — não espera a resposta inteira.
        const onSentence = (sentence) => {
            if (cancelled()) return;
            if (!firstSentenceAt) firstSentenceAt = Date.now();
            sentencesSpoken++;
            speakPromises.push(Promise.resolve(speak(guildId, sentence, speakOpts))
                .catch(err => ({ ok: false, error: err.message })));
        };
        const result = await ask({
            userId, username: name, speakerName: name, mode: 'voice',
            channelId: `voz:${guildId}`, memoryKey: `voz:${guildId}`,
            text: stt.text
        }, { ...deps, skipRate: true, onSentence });
        const iaMs = Date.now() - tAsk;
        const reply = result.ok ? result.reply : result.error;
        log(deps, `resposta pra ${name}: "${reply}"`);
        if (cancelled() && !sentencesSpoken) {
            log(deps, 'resposta cancelada por comando do criador, não falou');
            return { ok: true, name, transcript: stt.text, reply, spoken: { ok: false, cancelled: true } };
        }
        // Texto no chat em PARALELO com a fala, nunca antes segurando
        // a voz (antes: send awaitado, só depois falava).
        const textPromise = (textChannel && process.env.ULTRON_LISTEN_TEXT !== '0')
            ? textChannel.send(`🎙️ **${name}:** ${stt.text}\n🔴 **Ultron:** ${reply}`)
                .catch(() => {})
            : null;
        let spoken;
        if (sentencesSpoken) {
            const results = await Promise.all(speakPromises);
            spoken = results[results.length - 1] || { ok: true };
            spoken = { ...spoken, sentences: sentencesSpoken };
        } else {
            if (!firstSentenceAt) firstSentenceAt = Date.now();
            spoken = await speak(guildId, reply, speakOpts);
        }
        if (textPromise) await textPromise;
        if (session) session.echoUntil = Date.now() + ECHO_COOLDOWN_MS;
        const sttMs = stt.durationMs ?? (tAsk - tStart - decodeMs);
        const ttsMs = firstAudioAt ? firstAudioAt - firstSentenceAt : null;
        const totalToAudioMs = firstAudioAt ? silence + (firstAudioAt - tStart) : null;
        log(deps, `tempos ${name}: silêncio=${silence}ms decode=${decodeMs}ms ` +
            `stt=${Math.round(sttMs)}ms ia-1ª-frase=${firstSentenceAt - tAsk}ms ` +
            `ia-total=${iaMs}ms tts-até-fala=${ttsMs == null ? '?' : ttsMs + 'ms'} ` +
            `total-até-fala=${totalToAudioMs == null ? '?' : totalToAudioMs + 'ms'} ` +
            `(frases faladas: ${sentencesSpoken || 1})`);
        return { ok: true, name, transcript: stt.text, reply, provider: stt.provider, spoken,
            timings: { silenceMs: silence, decodeMs, sttMs: Math.round(sttMs),
                iaFirstSentenceMs: firstSentenceAt - tAsk, iaMs, ttsMs, totalToAudioMs } };
    };
    // Fila só da conversa; erro numa fala não mata a fila nem a escuta.
    session.conversationQueue = (session.conversationQueue || Promise.resolve())
        .then(converse, converse);
    return session.conversationQueue.catch(err => {
        logErr(deps, `erro respondendo ${name}:`, err.message);
        return { ok: false, ignored: 'erro-resposta', name, transcript: stt.text, error: err.message };
    });
}

// Assina os streams dos criadores na conexão atual. Chamado pelo
// ultron-voice ao entrar na call e quando um criador entra numa call
// onde o Ultron já está; para ao sair (stopListening).
function startListening(guildId, session, deps = {}) {
    const connection = session?.connection;
    if (!connection?.receiver) {
        logErr(deps, `sem receiver na conexão (guild ${guildId}) — escuta NÃO assinada`);
        return false;
    }
    const present = deps.presentCreatorIds || session.presentCreatorIds || [];
    if (session.listening && session.listeningConnection === connection) {
        for (const id of present) {
            log(deps, `assinando ${CREATORS.get(String(id)) || id} (já estava assinado, guild ${guildId})`);
        }
        return false;
    }
    if (session.listening) session.stopListening?.(); // conexão trocou: limpa a velha
    session.listening = true;
    session.listeningConnection = connection;
    session.activeStreams = new Map(); // userId -> stream (1 por criador)
    const voice = deps.voice || require('@discordjs/voice');
    const receiver = connection.receiver;

    const onSpeaking = (userId) => {
        const name = CREATORS.get(String(userId));
        if (!name) return; // só Hyoga e mimas, outros nem assinam
        // Vazamento antigo: speaking 'start' dispara várias vezes por fala
        // e cada subscribe empilhava data/end listeners no stream
        // (MaxListenersExceededWarning ao vivo). Um stream por criador.
        if (session.activeStreams.has(String(userId))) return;
        let stream;
        try {
            stream = receiver.subscribe(userId, {
                end: { behavior: voice.EndBehaviorType.AfterSilence, duration: silenceMs(deps) }
            });
        } catch (err) {
            logErr(deps, `subscribe falhou pra ${name}:`, err.message);
            return;
        }
        session.activeStreams.set(String(userId), stream);
        log(deps, `assinou stream de ${name} — ouvindo agora`);
        const packets = [];
        const startedWhileSpeaking = !!session.speaking;
        let finished = false;
        const onData = chunk => packets.push(chunk);
        const cleanup = () => {
            clearTimeout(timer);
            stream.off?.('data', onData);
            stream.off?.('end', onEnd);
            stream.off?.('error', onError);
            if (session.activeStreams.get(String(userId)) === stream) {
                session.activeStreams.delete(String(userId));
            }
            try { stream.destroy?.(); } catch { /* já destruído */ }
        };
        const finish = (err) => {
            if (finished) return;
            finished = true;
            cleanup();
            if (err) {
                logErr(deps, `stream de ${name} caiu:`, err.message);
                return; // próxima fala reassina do zero
            }
            // Sem fila serial aqui: comando ("cala a boca") precisa
            // interromper já; a serialização é só da conversa.
            handleUtterance({
                guildId, userId, packets, session,
                textChannel: session.textChannel, startedWhileSpeaking
            }, deps).catch(err2 => logErr(deps, 'erro na fala:', err2.message));
        };
        const onEnd = () => finish(null);
        const onError = err => finish(err);
        // Stream que nunca termina (criador desconectou falando etc.)
        const timer = setTimeout(() => {
            logErr(deps, `stream de ${name} estourou o tempo, destruindo`);
            finish(null);
        }, MAX_AUDIO_MS + silenceMs(deps) + 5000);
        timer.unref?.();
        stream.on('data', onData);
        stream.once('end', onEnd);
        stream.once('error', onError);
    };
    receiver.speaking.on('start', onSpeaking);
    session.stopListening = () => {
        session.listening = false;
        session.listeningConnection = null;
        receiver.speaking.off?.('start', onSpeaking);
        for (const stream of session.activeStreams?.values() || []) {
            try { stream.removeAllListeners?.(); } catch { /* ok */ }
            try { stream.destroy?.(); } catch { /* ok */ }
        }
        session.activeStreams?.clear();
    };
    log(deps, `escuta ativa (guild ${guildId}) — só Hyoga e mimas`);
    for (const [id, name] of CREATORS) {
        log(deps, present.map(String).includes(id)
            ? `assinando ${name} — presente na call, receiver pronto`
            : `assinando ${name} — aguardando entrar na call`);
    }
    // Acorda a função NVCF já, em background: a primeira fala real
    // não paga o cold start. Sem await — entrar na call não espera.
    warmupStt(guildId, session, deps);
    return true;
}

module.exports = {
    CREATORS, pcmToWav, decodeOpusPackets, cleanTranscript,
    transcribeFish, transcribeNvidia, transcribe, resetFishBreaker,
    warmupStt, isRetryableSttError, STT_TIMEOUT_MS,
    NVIDIA_ASR_FUNCTION_ID, NVIDIA_ASR_MODEL,
    voiceCommand, isEcho, handleUtterance, startListening,
    SILENCE_MS, silenceMs
};
