'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const listen = require('../src/ultron-listen');
const u = require('../src/ultron');

const HYOGA = '1524775374809202819';
const MIMAS = '1509917907822317702';
const fakeDecode = () => ({ pcm: Buffer.alloc(32000), durationMs: 1000 });

test('bug Silêncio: content vazio no 1º modelo, fallback responde', async () => {
    const models = [];
    const fetchFn = async (url, opts) => {
        models.push(JSON.parse(opts.body).model);
        if (models.length === 1) return { ok: true, status: 200, json: async () => ({
            choices: [{ message: { content: '', reasoning_content: 'pensando...' } }] }) };
        return { ok: true, status: 200, json: async () => ({
            choices: [{ message: { content: 'Acordado, criador.' } }] }) };
    };
    const r = await u.askUltron({ userId: HYOGA, username: 'Hyoga', channelId: 'c1', text: 'oi' },
        { env: { NVIDIA_API_KEY: 'x' }, fetch: fetchFn, skipRate: true });
    assert.equal(r.ok, true);
    assert.equal(r.reply, 'Acordado, criador.');
    assert.deepEqual(models, [u.MODEL_CHAIN[0], u.MODEL_CHAIN[1]]);
});

test('bug Silêncio: todos vazios, reasoning limpo é último recurso', async () => {
    const fetchFn = async () => ({ ok: true, status: 200, json: async () => ({
        choices: [{ message: { content: null,
            reasoning_content: 'O usuário é Hyoga.\n\nEstou ouvindo, criador.' } }] }) });
    const r = await u.askUltron({ userId: HYOGA, username: 'Hyoga', channelId: 'c2', text: 'oi' },
        { env: { NVIDIA_API_KEY: 'x' }, fetch: fetchFn, skipRate: true });
    assert.equal(r.ok, true);
    assert.equal(r.reply, 'Estou ouvindo, criador.');
    assert.equal(r.fromReasoning, true);
});

test('escuta: Hyoga fala, identifica, transcreve, responde falando e no texto', async () => {
    const sent = []; let spoken = null; let asked = null;
    const r = await listen.handleUtterance({
        guildId: 'g1', userId: HYOGA, packets: [Buffer.alloc(10)],
        session: {}, textChannel: { id: 'geral', send: async t => sent.push(t) }
    }, {
        decode: fakeDecode,
        transcribe: async () => ({ text: 'ultron, você está aí?', provider: 'fish' }),
        ask: async (input) => { asked = input; return { ok: true, reply: 'Sempre estive.' }; },
        speak: async (g, text) => { spoken = text; return { ok: true }; }
    });
    assert.equal(r.ok, true);
    assert.equal(r.name, 'Hyoga');
    assert.equal(asked.username, 'Hyoga');
    assert.equal(spoken, 'Sempre estive.');
    assert.match(sent[0], /Hyoga:.*você está aí/);
});

test('escuta: mimas identificado pelo ID', async () => {
    const r = await listen.handleUtterance({
        guildId: 'g1', userId: MIMAS, packets: [Buffer.alloc(10)], session: {}
    }, {
        decode: fakeDecode,
        transcribe: async () => ({ text: 'fala ultron', provider: 'fish' }),
        ask: async (i) => ({ ok: true, reply: `Olá, ${i.username}.` }),
        speak: async () => ({ ok: true })
    });
    assert.equal(r.name, 'mimas');
    assert.equal(r.reply, 'Olá, mimas.');
});

test('escuta: não-criador ignorado de verdade, nem transcreve', async () => {
    let called = false;
    const r = await listen.handleUtterance({
        guildId: 'g1', userId: '999', packets: [Buffer.alloc(10)], session: {}
    }, { decode: fakeDecode, transcribe: async () => { called = true; return { text: 'oi' }; } });
    assert.equal(r.ignored, 'nao-criador');
    assert.equal(called, false);
});

test('escuta: eco da própria voz descartado, fala curta descartada', async () => {
    const echo = await listen.handleUtterance({
        guildId: 'g1', userId: HYOGA, packets: [Buffer.alloc(10)],
        session: { speaking: true, lastSpokenText: 'Humanos sempre tao previsiveis e barulhentos' },
        startedWhileSpeaking: true
    }, { decode: fakeDecode,
        transcribe: async () => ({ text: 'humanos sempre tao previsiveis', provider: 'fish' }),
        log: () => {}, logError: () => {} });
    assert.equal(echo.ignored, 'eco');
    const short = await listen.handleUtterance({
        guildId: 'g1', userId: HYOGA, packets: [Buffer.alloc(10)], session: {}
    }, { decode: () => ({ pcm: Buffer.alloc(100), durationMs: 100 }) });
    assert.equal(short.ignored, 'curta');
});

test('STT Fish: endpoint, auth, model header, multipart pt-BR', async () => {
    let cap = null;
    const fetchFn = async (url, opts) => {
        cap = { url, opts };
        return { ok: true, status: 200, json: async () => ({
            text: '<|speaker:0|> acordou, ultron? [laughter]' }) };
    };
    const text = await listen.transcribeFish(listen.pcmToWav(Buffer.alloc(3200)), {
        env: { FISH_API_KEY: 'segredo' }, fetch: fetchFn });
    assert.equal(cap.url, 'https://api.fish.audio/v1/asr');
    assert.equal(cap.opts.headers.Authorization, 'Bearer segredo');
    assert.equal(cap.opts.headers.model, 'transcribe-2-pro');
    assert.equal(cap.opts.body.get('language'), 'pt-BR');
    assert.ok(cap.opts.body.get('audio'));
    assert.equal(text, 'acordou, Ultron?');
});

test('STT NVIDIA: NVCF Parakeet multilíngue, multipart multi, auth', async () => {
    let cap = null;
    const fetchFn = async (url, opts) => {
        cap = { url, opts };
        return { ok: true, status: 200, json: async () => ({ text: 'oi Ultron' }) };
    };
    const text = await listen.transcribeNvidia(listen.pcmToWav(Buffer.alloc(3200)), {
        env: { NVIDIA_API_KEY: 'nvapi-x' }, fetch: fetchFn });
    assert.equal(cap.url,
        'https://71203149-d3b7-4460-8231-1be2543a1fca.invocation.api.nvcf.nvidia.com/v1/audio/transcriptions');
    assert.equal(cap.opts.headers.Authorization, 'Bearer nvapi-x');
    assert.equal(cap.opts.body.get('language'), 'multi');
    assert.ok(cap.opts.body.get('file'));
    assert.equal(text, 'oi Ultron');
});

test('STT: NVIDIA principal; erro loga corpo sem chave', async () => {
    listen.resetFishBreaker();
    const urls = [];
    const fetchFn = async (url) => {
        urls.push(url);
        if (url.includes('nvcf')) return { ok: false, status: 404,
            text: async () => 'function nvapi-segredo not found' };
        return { ok: true, status: 200, json: async () => ({ text: 'oi Ultron' }) };
    };
    const r = await listen.transcribe(listen.pcmToWav(Buffer.alloc(3200)), {
        env: { ULTRON_STT_LOCAL: '0', FISH_API_KEY: 'a', NVIDIA_API_KEY: 'nvapi-segredo' }, fetch: fetchFn });
    assert.equal(r.provider, 'fish'); // NVIDIA caiu, Fish reserva
    assert.match(urls[0], /invocation\.api\.nvcf\.nvidia\.com/);
});

test('STT: Fish 402 abre circuit breaker de 30min', async () => {
    listen.resetFishBreaker();
    let fishCalls = 0;
    const fetchFn = async (url) => {
        if (url.includes('fish')) { fishCalls++;
            return { ok: false, status: 402, text: async () => 'insufficient credit' }; }
        return { ok: false, status: 500, text: async () => 'boom' };
    };
    const env = { ULTRON_STT_LOCAL: '0', FISH_API_KEY: 'a', NVIDIA_API_KEY: 'b' };
    const wav = listen.pcmToWav(Buffer.alloc(3200));
    const r1 = await listen.transcribe(wav, { env, fetch: fetchFn, now: () => 1000 });
    assert.match(r1.errors.join(';'), /Fish ASR 402: insufficient credit/);
    assert.match(r1.errors.join(';'), /pausado por 30min/);
    const r2 = await listen.transcribe(wav, { env, fetch: fetchFn, now: () => 2000 });
    assert.equal(fishCalls, 1); // segunda fala nem tenta Fish
    assert.match(r2.errors.join(';'), /circuit breaker/);
    // depois de 30min tenta de novo
    await listen.transcribe(wav, { env, fetch: fetchFn, now: () => 1000 + 31 * 60 * 1000 });
    assert.equal(fishCalls, 2);
    listen.resetFishBreaker();
});

test('WAV: header RIFF 16kHz mono válido', () => {
    const wav = listen.pcmToWav(Buffer.alloc(32000));
    assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
    assert.equal(wav.readUInt32LE(24), 16000);
    assert.equal(wav.readUInt16LE(22), 1);
});

const quiet = { log: () => {}, logError: () => {} };
const utterance = (userId, text, session = {}, extra = {}) => listen.handleUtterance(
    { guildId: 'g-conversa', userId, packets: [Buffer.alloc(10)], session },
    { decode: fakeDecode, transcribe: async () => ({ text, provider: 'fish' }),
      speak: async () => ({ ok: true }), ...quiet, ...extra });

test('conversa: nome de quem falou no prompt e memória compartilhada dos dois', async () => {
    const bodies = [];
    const fetchFn = async (url, opts) => {
        bodies.push(JSON.parse(opts.body));
        return { ok: true, status: 200, json: async () => ({
            choices: [{ message: { content: 'Entendido.' } }] }) };
    };
    const deps = { env: { NVIDIA_API_KEY: 'x' }, fetch: fetchFn };
    await utterance(HYOGA, 'mimas chegou?', {}, deps);
    await utterance(MIMAS, 'cheguei sim', {}, deps);
    // prompt da 2ª: quem acabou de falar é mimas, modo conversa falável
    assert.match(bodies[1].messages[0].content, /Quem acabou de falar foi mimas/);
    assert.match(bodies[1].messages[0].content, /CONVERSE/);
    assert.match(bodies[1].messages[0].content, /Nunca repita, transcreva/);
    // histórico compartilhado marca quem disse o quê
    const hist = bodies[1].messages.map(m => m.content).join('\n');
    assert.match(hist, /\[Hyoga falando na call\] mimas chegou\?/);
    assert.match(hist, /\[mimas falando na call\] cheguei sim/);
});

test('comandos por voz: cala a boca, fica quieto, pode falar, sai da call', async () => {
    const session = {}; let stopped = 0; let left = 0; const spoken = [];
    const deps = {
        stopSpeaking: () => { stopped++; return { ok: true }; },
        leaveCall: () => { left++; return { ok: true }; },
        speak: async (g, t) => { spoken.push(t); return { ok: true }; },
        ask: async () => { throw new Error('comando não vai pra IA'); }
    };
    let r = await utterance(HYOGA, 'Ultron, cala a boca', session, deps);
    assert.equal(r.command, 'stop'); assert.equal(stopped, 1);
    r = await utterance(MIMAS, 'fica quieto', session, deps);
    assert.equal(r.command, 'quiet'); assert.equal(session.listenPaused, true);
    r = await utterance(HYOGA, 'e aí, tá ouvindo?', session, deps);
    assert.equal(r.ignored, 'pausado');
    r = await utterance(HYOGA, 'pode falar', session, deps);
    assert.equal(r.command, 'resume'); assert.equal(session.listenPaused, false);
    assert.match(spoken.at(-1), /Voltei, Hyoga/);
    r = await utterance(MIMAS, 'sai da call', session, deps);
    assert.equal(r.command, 'leave'); assert.equal(left, 1);
    assert.match(spoken.at(-1), /Saindo, mimas/);
});

test('recuperação: erro de STT e de IA não matam a escuta', async () => {
    const session = {}; let n = 0;
    const deps = {
        transcribe: async () => (++n === 1
            ? { text: '', provider: null, errors: ['Fish ASR 403'] }
            : { text: 'oi Ultron', provider: 'nvidia' }),
        ask: async () => { if (n === 2) throw new Error('IA caiu'); return { ok: true, reply: 'Voltei.' }; }
    };
    let r = await utterance(HYOGA, 'x', session, deps);
    assert.equal(r.ignored, 'sem-transcricao');
    r = await utterance(HYOGA, 'x', session, deps);
    assert.equal(r.ignored, 'erro-resposta');
    r = await utterance(HYOGA, 'x', session, deps);
    assert.equal(r.ok, true); assert.equal(r.reply, 'Voltei.');
});

test('vazamento: speaking repetido não empilha listeners no stream', async () => {
    const { EventEmitter } = require('node:events');
    const speaking = new EventEmitter();
    let subscribes = 0; let stream;
    const receiver = { speaking, subscribe: () => {
        subscribes++;
        stream = new EventEmitter(); stream.destroy = () => {};
        return stream;
    } };
    const session = { connection: { receiver }, textChannel: null };
    const deps = { voice: { EndBehaviorType: { AfterSilence: 1 } }, ...quiet,
        decode: fakeDecode, transcribe: async () => ({ text: 'oi', provider: 'fish' }),
        ask: async () => ({ ok: true, reply: 'Oi, Hyoga.' }),
        speak: async () => ({ ok: true }) };
    assert.equal(listen.startListening('g-leak', session, deps), true);
    assert.equal(listen.startListening('g-leak', session, deps), false); // já assinado
    for (let i = 0; i < 15; i++) speaking.emit('start', HYOGA);
    assert.equal(subscribes, 1);
    assert.equal(stream.listenerCount('data'), 1);
    assert.equal(stream.listenerCount('end'), 1);
    stream.emit('data', Buffer.alloc(10));
    stream.emit('end');
    assert.equal(stream.listenerCount('data'), 0);
    assert.equal(stream.listenerCount('end'), 0);
    assert.equal(session.activeStreams.size, 0);
    speaking.emit('start', HYOGA); // próxima fala reassina limpo
    assert.equal(subscribes, 2);
    session.stopListening();
    assert.equal(speaking.listenerCount('start'), 0);
    assert.equal(session.activeStreams.size, 0);
});

test('stopSpeaking interrompe fala e limpa fila', async () => {
    const v = require('../src/ultron-voice');
    const { EventEmitter } = require('node:events');
    const player = new EventEmitter();
    player.play = () => {}; // nunca fica idle sozinho
    player.stop = () => setImmediate(() => player.emit('idle'));
    v._sessions.set('g-stop', {
        connection: { subscribe: () => {} }, player,
        queue: [], speaking: false, speakGeneration: 0
    });
    const deps = { voice: { createAudioResource: s => ({ s }),
            AudioPlayerStatus: { Idle: 'idle' }, StreamType: { Arbitrary: 1 } },
        synthesize: async () => ({}), music: { getQueue: () => null } };
    const talking = v.speak('g-stop', 'falando sem parar', deps);
    await new Promise(r => setImmediate(r));
    await v.speak('g-stop', 'enfileirada', deps);
    const r = v.stopSpeaking('g-stop');
    assert.equal(r.wasSpeaking, true);
    await talking;
    const s = v._sessions.get('g-stop');
    assert.equal(s.queue.length, 0);
    assert.equal(s.speaking, false);
    v._sessions.delete('g-stop');
});

test('STT NVCF: timeout (cold start) tem retry 1x e loga o tempo', async () => {
    assert.equal(listen.STT_TIMEOUT_MS, 90000);
    listen.resetFishBreaker();
    let calls = 0; const logs = [];
    const fetchFn = async () => {
        calls++;
        if (calls === 1) {
            const err = new Error('The operation was aborted due to timeout');
            err.name = 'TimeoutError';
            throw err;
        }
        return { ok: true, status: 200, json: async () => ({ text: 'acordou, Ultron' }) };
    };
    const r = await listen.transcribe(listen.pcmToWav(Buffer.alloc(3200)), {
        env: { ULTRON_STT_LOCAL: '0', NVIDIA_API_KEY: 'nvapi-x' }, fetch: fetchFn, retryDelayMs: 0,
        log: (...a) => logs.push(a.join(' ')), logError: () => {} });
    assert.equal(calls, 2);
    assert.equal(r.provider, 'nvidia');
    assert.equal(r.text, 'acordou, Ultron');
    assert.equal(typeof r.durationMs, 'number');
    assert.match(logs.join('\n'), /retry 1x/);
    assert.match(logs.join('\n'), /transcrição nvidia em \d+ms/);
});

test('STT NVCF: 5xx tem retry 1x, 4xx não repete', async () => {
    let calls = 0;
    const flaky = async () => (++calls === 1
        ? { ok: false, status: 503, text: async () => 'function waking up' }
        : { ok: true, status: 200, json: async () => ({ text: 'oi' }) });
    const text = await listen.transcribeNvidia(listen.pcmToWav(Buffer.alloc(3200)), {
        env: { NVIDIA_API_KEY: 'x' }, fetch: flaky, retryDelayMs: 0, ...quiet });
    assert.equal(text, 'oi');
    assert.equal(calls, 2);
    calls = 0;
    const notFound = async () => { calls++;
        return { ok: false, status: 404, text: async () => 'nope' }; };
    await assert.rejects(
        listen.transcribeNvidia(listen.pcmToWav(Buffer.alloc(3200)), {
            env: { NVIDIA_API_KEY: 'x' }, fetch: notFound, retryDelayMs: 0, ...quiet }),
        /NVIDIA ASR 404/);
    assert.equal(calls, 1);
});

test('warmup STT: dispara ao entrar na call sem bloquear a escuta', async () => {
    const { EventEmitter } = require('node:events');
    const speaking = new EventEmitter();
    const receiver = { speaking, subscribe: () => new EventEmitter() };
    const session = { connection: { receiver }, textChannel: null };
    let release; let warmWav = null;
    const deps = { voice: { EndBehaviorType: { AfterSilence: 1 } }, ...quiet,
        env: { ULTRON_STT_LOCAL: '0', NVIDIA_API_KEY: 'x' },
        warmupTranscribe: (wav) => { warmWav = wav;
            return new Promise(r => { release = r; }); } };
    // retorna já, com warmup ainda pendente e escuta assinada
    assert.equal(listen.startListening('g-warm', session, deps), true);
    assert.equal(session.listening, true);
    assert.equal(speaking.listenerCount('start'), 1);
    assert.ok(session.sttWarmupPromise);
    assert.equal(warmWav.length, 44 + 16000); // silêncio 0,5s 16kHz mono
    assert.equal(warmWav.toString('ascii', 0, 4), 'RIFF');
    release('');
    await session.sttWarmupPromise;
    // cooldown: reentrada rápida não dispara de novo
    assert.equal(listen.warmupStt('g-warm', session, deps), null);
    session.stopListening();
});

test('warmup STT: falha não quebra nada, só loga', async () => {
    const logs = [];
    const session = {};
    const p = listen.warmupStt('g-warm-fail', session, {
        env: { ULTRON_STT_LOCAL: '0', NVIDIA_API_KEY: 'x' },
        warmupTranscribe: async () => { throw new Error('NVCF 503'); },
        log: (...a) => logs.push(a.join(' ')), logError: () => {} });
    await p; // resolve mesmo falhando
    assert.match(logs.join('\n'), /warmup STT falhou em \d+ms: NVCF 503/);
    // sem chave NVIDIA nem dispara
    assert.equal(listen.warmupStt('g-sem-chave', {}, { env: { ULTRON_STT_LOCAL: '0' }, ...quiet }), null);
});
