'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const listen = require('../src/ultron-listen');
const u = require('../src/ultron');
const v = require('../src/ultron-voice');

const HYOGA = '1524775374809202819';
const quiet = { log: () => {}, logError: () => {} };
const fakeDecode = () => ({ pcm: Buffer.alloc(32000), durationMs: 1000 });
const sleep = ms => new Promise(r => setTimeout(r, ms));

test('latência: silêncio de fim de fala 600ms configurável', () => {
    assert.equal(listen.SILENCE_MS, 600);
    assert.equal(listen.silenceMs({ env: {} }), 600);
    assert.equal(listen.silenceMs({ env: { ULTRON_SILENCE_MS: '450' } }), 450);
    assert.equal(listen.silenceMs({ silenceMs: 800, env: {} }), 800);
    assert.equal(listen.silenceMs({ env: { ULTRON_SILENCE_MS: 'lixo' } }), 600);
    // subscribe usa o valor configurado
    let duration = null;
    const speaking = new EventEmitter();
    const receiver = { speaking, subscribe: (id, opts) => {
        duration = opts.end.duration;
        const s = new EventEmitter(); s.destroy = () => {}; return s;
    } };
    const session = { connection: { receiver }, textChannel: null };
    listen.startListening('g-sil', session, {
        voice: { EndBehaviorType: { AfterSilence: 1 } },
        env: { ULTRON_SILENCE_MS: '500', ULTRON_STT_LOCAL: '0' }, ...quiet });
    speaking.emit('start', HYOGA);
    assert.equal(duration, 500);
    session.stopListening();
});

test('latência IA voz: modelo rápido primeiro, max_tokens menor, chat intacto', async () => {
    const bodies = [];
    const fetchFn = async (url, opts) => {
        bodies.push(JSON.parse(opts.body));
        return { ok: true, status: 200, json: async () => ({
            choices: [{ message: { content: 'Fala, Hyoga.' } }] }) };
    };
    const env = { NVIDIA_API_KEY: 'x' };
    await u.askUltron({ userId: HYOGA, username: 'Hyoga', channelId: 'voz:g',
        mode: 'voice', speakerName: 'Hyoga', text: 'oi' },
        { env, fetch: fetchFn, skipRate: true });
    assert.equal(bodies[0].model, 'nvidia/nemotron-3.5-lightning-30b-a3b');
    assert.equal(bodies[0].max_tokens, 120);
    assert.deepEqual(bodies.slice(0,3).map(b=>b.model), u.VOICE_MODEL_CHAIN.slice(0,3)); // corrida: 3 juntos
    assert.equal(bodies[0].temperature, 0.9);
    assert.deepEqual(bodies[0].chat_template_kwargs, { enable_thinking: false });
    await u.askUltron({ userId: HYOGA, username: 'Hyoga', channelId: 'chat1', text: 'oi' },
        { env, fetch: fetchFn, skipRate: true });
    assert.equal(bodies[3].model, u.MODEL_CHAIN[0]); // chat não mudou
    assert.equal(bodies[3].max_tokens, 1200);
    assert.equal(bodies[3].chat_template_kwargs, undefined); // chat intacto
    assert.deepEqual(u.voiceModelChain({ NVIDIA_VOICE_MODEL: 'custom/x' })[0], 'custom/x');
});

test('corrida voz: erro do rápido não trava, outro vence', async () => {
    const models = [];
    const fetchFn = async (url, opts) => {
        models.push(JSON.parse(opts.body).model);
        if (models.length === 1) {
            const err = new Error('aborted'); err.name = 'AbortError'; throw err;
        }
        return { ok: true, status: 200, json: async () => ({
            choices: [{ message: { content: 'Voltei.' } }] }) };
    };
    const r = await u.askUltron({ userId: HYOGA, username: 'Hyoga', channelId: 'voz:g2',
        mode: 'voice', speakerName: 'Hyoga', text: 'oi' },
        { env: { NVIDIA_API_KEY: 'x' }, fetch: fetchFn, skipRate: true });
    assert.equal(r.ok, true);
    assert.deepEqual(models, u.VOICE_MODEL_CHAIN.slice(0,3));
    assert.equal(r.model, u.VOICE_MODEL_CHAIN[1]);
});

test('streaming: frases emitidas enquanto gera, sem esperar o fim', async () => {
    const events = [];
    async function* sse() {
        yield 'data: {"choices":[{"delta":{"content":"Fala, Hyoga. "}}]}\n\n';
        events.push('delta1');
        await sleep(30);
        yield 'data: {"choices":[{"delta":{"content":"Tudo certo por aqui? "}}]}\n\n';
        events.push('delta2');
        yield 'data: {"choices":[{"delta":{"content":"Saudade de conversar."}}]}\n\n';
        yield 'data: [DONE]\n\n';
    }
    let body = null;
    const fetchFn = async (url, opts) => {
        body = JSON.parse(opts.body);
        return { ok: true, status: 200, body: sse() };
    };
    const sentences = [];
    const r = await u.askUltron({ userId: HYOGA, username: 'Hyoga', channelId: 'voz:g3',
        mode: 'voice', speakerName: 'Hyoga', text: 'oi' },
        { env: { NVIDIA_API_KEY: 'x' }, fetch: fetchFn, skipRate: true,
          onSentence: s => { sentences.push(s); events.push(`frase:${s}`); } });
    assert.equal(body.stream, true);
    assert.equal(r.ok, true);
    assert.equal(r.streamed, true);
    assert.deepEqual(sentences,
        ['Fala, Hyoga.', 'Tudo certo por aqui?', 'Saudade de conversar.']);
    // 1ª frase saiu antes do 2º delta chegar: fala começa sem esperar o fim
    assert.ok(events.indexOf('frase:Fala, Hyoga.') < events.indexOf('delta2'));
    assert.match(r.reply, /Fala, Hyoga\. Tudo certo/);
});

test('conversa: fala por frase, texto em paralelo, tempos logados', async () => {
    const order = []; const logs = [];
    const r = await listen.handleUtterance({
        guildId: 'g-lat', userId: HYOGA, packets: [Buffer.alloc(10)], session: {},
        textChannel: { id: 'geral', send: async () => {
            await sleep(40); order.push('texto'); } }
    }, {
        decode: fakeDecode,
        transcribe: async () => ({ text: 'oi ultron', provider: 'local', durationMs: 500 }),
        ask: async (input, deps) => {
            deps.onSentence('Fala, Hyoga.');
            await sleep(10);
            deps.onSentence('Tudo certo?');
            return { ok: true, reply: 'Fala, Hyoga. Tudo certo?' };
        },
        speak: async (g, text, opts) => {
            order.push(`fala:${text}`);
            assert.equal(opts.latency, 'low');
            opts.onSpeakStart?.();
            await sleep(5);
            return { ok: true };
        },
        log: (...a) => logs.push(a.join(' ')), logError: () => {}
    });
    assert.equal(r.ok, true);
    assert.equal(r.spoken.sentences, 2);
    // voz não esperou o texto do chat (40ms) pra começar
    assert.equal(order[0], 'fala:Fala, Hyoga.');
    assert.ok(order.indexOf('texto') > order.indexOf('fala:Tudo certo?'));
    assert.match(logs.join('\n'),
        /tempos Hyoga: silêncio=600ms decode=\d+ms stt=500ms ia-1ª-frase=\d+ms ia-total=\d+ms tts-até-fala=\d+ms total-até-fala=\d+ms/);
    assert.equal(r.timings.silenceMs, 600);
    assert.ok(r.timings.totalToAudioMs >= 600);
});

test('TTS Fish: latency low no modo voz, balanced fora dele', async () => {
    const bodies = [];
    const fetchFn = async (url, opts) => {
        bodies.push(JSON.parse(opts.body));
        return { ok: true, status: 200,
            body: require('node:stream').Readable.toWeb(
                require('node:stream').Readable.from([Buffer.from('mp3')])) };
    };
    const env = { FISH_API_KEY: 'k', FISH_VOICE_ID: 'voz1' };
    await v.synthesizeFish('oi', { env, fetch: fetchFn, latency: 'low' });
    await v.synthesizeFish('oi', { env, fetch: fetchFn });
    assert.equal(bodies[0].latency, 'low');
    assert.equal(bodies[1].latency, 'balanced');
});

test('speak: prefetch sintetiza a próxima frase enquanto a atual toca', async () => {
    const events = [];
    const player = new EventEmitter();
    player.play = () => { events.push('play'); setTimeout(() => player.emit('idle'), 30); };
    player.stop = () => {};
    v._sessions.set('g-prefetch', {
        connection: { subscribe: () => {} }, player,
        queue: [], speaking: false, speakGeneration: 0
    });
    const deps = { voice: { createAudioResource: s => ({ s }),
            AudioPlayerStatus: { Idle: 'idle' }, StreamType: { Arbitrary: 1 } },
        synthesize: async (text) => { events.push(`synth:${text}`); await sleep(5); return {}; },
        music: { getQueue: () => null }, ...quiet };
    const first = v.speak('g-prefetch', 'primeira frase', deps);
    await v.speak('g-prefetch', 'segunda frase', deps);
    await first;
    // synth da 2ª rodou DURANTE o play da 1ª (prefetch), não após o idle
    assert.deepEqual(events,
        ['synth:primeira frase', 'play', 'synth:segunda frase', 'play']);
    v._sessions.delete('g-prefetch');
});

test('voz: corrida só com os 3 rápidos do probe, thinking off em todos', async () => {
    assert.equal(u.VOICE_TIMEOUT_MS, 10000); // teto total
    assert.equal(u.VOICE_MAX_TOKENS, 120);
    // probe 2026-12-29: lightning ~2,5s, nano-omni ~2,8s, super-vl ~3,1s;
    // gemma 404 sempre, glm ~131s e bolt instável — fora da voz
    assert.deepEqual(u.VOICE_MODEL_CHAIN, [
        'nvidia/nemotron-3.5-lightning-30b-a3b',
        'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning',
        'nvidia/nemotron-3.5-super-vl-120b-a12b']);
    assert.ok(!u.MODEL_CHAIN.some(m => m.includes('gemma'))); // chat sem gemma (404)
    const bodies = [];
    const fetchFn = async (url, opts) => {
        bodies.push(JSON.parse(opts.body));
        return { ok: false, status: 500, json: async () => ({}) };
    };
    await u.askUltron({ userId: HYOGA, username: 'Hyoga', channelId: 'voz:th',
        mode: 'voice', speakerName: 'Hyoga', text: 'oi' },
        { env: { NVIDIA_API_KEY: 'x' }, fetch: fetchFn, skipRate: true });
    assert.deepEqual(bodies.map(b => b.model), u.VOICE_MODEL_CHAIN);
    for (const b of bodies) {
        assert.equal(b.max_tokens, 120);
        assert.deepEqual(b.chat_template_kwargs, { enable_thinking: false }, b.model);
    }
});

test('voz: raciocínio vazado nunca é falado (content e reasoning_content)', async () => {
    // content com meta em inglês antes da resposta real
    const fetchFn = async () => ({ ok: true, status: 200, json: async () => ({
        choices: [{ message: {
            content: 'Identify Key Elements: the user is asking about the call. ' +
                'I should respond in Portuguese. Fala, Hyoga! Tô aqui contigo.',
            reasoning_content: 'The user wants a greeting. I need to answer warmly.'
        } }] }) });
    const sentences = [];
    const r = await u.askUltron({ userId: HYOGA, username: 'Hyoga', channelId: 'voz:leak',
        mode: 'voice', speakerName: 'Hyoga', text: 'oi' },
        { env: { NVIDIA_API_KEY: 'x' }, fetch: fetchFn, skipRate: true,
          onSentence: s => sentences.push(s) });
    assert.equal(r.ok, true);
    assert.equal(r.reply, 'Fala, Hyoga! Tô aqui contigo.');
    assert.deepEqual(sentences, ['Fala, Hyoga!', 'Tô aqui contigo.']);
    assert.doesNotMatch(sentences.join(' '), /Identify|user is|Portuguese/);
    // só reasoning_content, content vazio: cai pro próximo, nunca fala reasoning
    let calls = 0;
    const fetch2 = async () => {
        calls++;
        return { ok: true, status: 200, json: async () => ({ choices: [{ message:
            calls === 1
                ? { content: '', reasoning_content: 'Let me think about this carefully.' }
                : { content: 'Pronto, voltei.' } }] }) };
    };
    const r2 = await u.askUltron({ userId: HYOGA, username: 'Hyoga', channelId: 'voz:leak2',
        mode: 'voice', speakerName: 'Hyoga', text: 'oi' },
        { env: { NVIDIA_API_KEY: 'x' }, fetch: fetch2, skipRate: true });
    assert.equal(r2.reply, 'Pronto, voltei.');
    assert.equal(calls, 3); // corrida: os 3 dispararam, vazio não vence
    // think block + sanitize direto
    assert.equal(u.sanitizeVoiceText('<think>plan in english</think>Oi, mimas.'),
        'Oi, mimas.');
    assert.equal(u.sanitizeVoiceText('Identify the key elements of the request.'), '');
});

test('voz: streaming descarta frase de raciocínio e fala só a resposta', async () => {
    async function* sse() {
        yield 'data: {"choices":[{"delta":{"content":"Identify Key Elements of the conversation. "}}]}\n\n';
        yield 'data: {"choices":[{"delta":{"content":"The user is asking how I am. "}}]}\n\n';
        yield 'data: {"choices":[{"delta":{"content":"Tô bem, Hyoga. E tu?"}}]}\n\n';
        yield 'data: [DONE]\n\n';
    }
    const sentences = [];
    const r = await u.askUltron({ userId: HYOGA, username: 'Hyoga', channelId: 'voz:leak3',
        mode: 'voice', speakerName: 'Hyoga', text: 'como tu tá?' },
        { env: { NVIDIA_API_KEY: 'x' }, skipRate: true,
          fetch: async () => ({ ok: true, status: 200, body: sse() }),
          onSentence: s => sentences.push(s) });
    assert.deepEqual(sentences, ['Tô bem, Hyoga.', 'E tu?']);
    assert.equal(r.reply, 'Tô bem, Hyoga. E tu?');
});

test('corrida voz: modelo pendurado não trava os outros (sinal aborta)', async () => {
    const models = [];
    const fetchFn = (url, opts) => new Promise((resolve, reject) => {
        const body = JSON.parse(opts.body);
        models.push(body.model);
        if (models.length === 1) {
            opts.signal.addEventListener('abort', () => {
                const e = new Error('aborted'); e.name = 'AbortError'; reject(e);
            });
            return; // pendura até o timeout de 8s... encurtado via deps abaixo
        }
        resolve({ ok: true, status: 200, json: async () => ({
            choices: [{ message: { content: 'Cheguei.' } }] }) });
    });
    const r = await u.askUltron({ userId: HYOGA, username: 'Hyoga', channelId: 'voz:to',
        mode: 'voice', speakerName: 'Hyoga', text: 'oi' },
        { env: { NVIDIA_API_KEY: 'x' }, fetch: fetchFn, skipRate: true, timeoutMs: 30 });
    assert.equal(r.ok, true);
    assert.equal(r.reply, 'Cheguei.');
    assert.deepEqual(models, u.VOICE_MODEL_CHAIN.slice(0,3));
    assert.equal(r.model, u.VOICE_MODEL_CHAIN[1]);
});

test('corrida voz: 3 disparam juntos, 1ª frase limpa vence, perdedores abortados sem falar', async () => {
    const started = []; const signals = {}; const logs = [];
    const delays = { 'nvidia/nemotron-3.5-lightning-30b-a3b': 90,
        'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning': 60,
        'nvidia/nemotron-3.5-super-vl-120b-a12b': 10 };
    const fetchFn = (url, opts) => new Promise((resolve, reject) => {
        const body = JSON.parse(opts.body);
        started.push(body.model); signals[body.model] = opts.signal;
        assert.equal(body.stream, true);
        assert.equal(body.max_tokens, 120);
        const t = setTimeout(() => resolve({ ok: true, status: 200, body: (async function* () {
            yield `data: {"choices":[{"delta":{"content":"Resposta do ${body.model}. "}}]}\n\n`;
            yield 'data: {"choices":[{"delta":{"content":"Segunda frase."}}]}\n\n';
            yield 'data: [DONE]\n\n';
        })() }), delays[body.model]);
        opts.signal.addEventListener('abort', () => {
            clearTimeout(t);
            const e = new Error('aborted'); e.name = 'AbortError'; reject(e);
        });
    });
    const sentences = [];
    const t0 = Date.now();
    const r = await u.askUltron({ userId: HYOGA, username: 'Hyoga', channelId: 'voz:race1',
        mode: 'voice', speakerName: 'Hyoga', text: 'oi' },
        { env: { NVIDIA_API_KEY: 'x' }, fetch: fetchFn, skipRate: true,
          onSentence: s => sentences.push(s), log: (...a) => logs.push(a.join(' ')) });
    assert.deepEqual(started, u.VOICE_MODEL_CHAIN.slice(0, 3)); // juntos, sem fila
    assert.equal(r.ok, true);
    assert.equal(r.model, 'nvidia/nemotron-3.5-super-vl-120b-a12b'); // mais rápido vence, não o 1º da fila
    assert.ok(Date.now() - t0 < 60, 'não esperou lightning/nano-omni');
    assert.deepEqual(sentences,
        ['Resposta do nvidia/nemotron-3.5-super-vl-120b-a12b.', 'Segunda frase.']); // sem duplicar
    assert.equal(signals['nvidia/nemotron-3.5-lightning-30b-a3b'].aborted, true);
    assert.equal(signals['nvidia/nemotron-3-nano-omni-30b-a3b-reasoning'].aborted, true);
    assert.equal(signals['nvidia/nemotron-3.5-super-vl-120b-a12b'].aborted, false);
    assert.match(logs.join('\n'),
        /vencedor nvidia\/nemotron-3\.5-super-vl-120b-a12b em \d+ms/);
    assert.equal(typeof r.raceMs, 'number');
});

test('corrida voz: frase de raciocínio não vence; limpa de outro modelo vence', async () => {
    const fetchFn = async (url, opts) => {
        const model = JSON.parse(opts.body).model;
        const content = model.includes('lightning')
            ? 'Identify Key Elements of the request. '
            : 'Fala, Hyoga. ';
        return { ok: true, status: 200, body: (async function* () {
            yield `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`;
            await sleep(model.includes('lightning') ? 0 : 20);
            yield `data: ${JSON.stringify({ choices: [{ delta: { content: 'Tô aqui.' } }] })}\n\n`;
            yield 'data: [DONE]\n\n';
        })() };
    };
    const sentences = [];
    const r = await u.askUltron({ userId: HYOGA, username: 'Hyoga', channelId: 'voz:race2',
        mode: 'voice', speakerName: 'Hyoga', text: 'oi' },
        { env: { NVIDIA_API_KEY: 'x' }, fetch: fetchFn, skipRate: true,
          onSentence: s => sentences.push(s), log: () => {} });
    assert.equal(r.ok, true);
    assert.notEqual(r.model, 'nvidia/nemotron-3.5-lightning-30b-a3b');
    assert.deepEqual(sentences, ['Fala, Hyoga.', 'Tô aqui.']);
});

test('corrida voz: os 3 caem sem reserva; teto total aborta todos', async () => {
    const models = [];
    const fetchFn = async (url, opts) => {
        models.push(JSON.parse(opts.body).model);
        return { ok: false, status: 503, json: async () => ({}) };
    };
    const r = await u.askUltron({ userId: HYOGA, username: 'Hyoga', channelId: 'voz:race3',
        mode: 'voice', speakerName: 'Hyoga', text: 'oi' },
        { env: { NVIDIA_API_KEY: 'x' }, fetch: fetchFn, skipRate: true, log: () => {} });
    assert.equal(r.ok, false);
    assert.match(r.error, /503/);
    assert.deepEqual(models, u.VOICE_MODEL_CHAIN); // só os 3, sem 4º de reserva

    const signals = [];
    const hang = (url, opts) => new Promise((resolve, reject) => {
        signals.push(opts.signal);
        opts.signal.addEventListener('abort', () => {
            const e = new Error('aborted'); e.name = 'AbortError'; reject(e);
        });
    });
    const t0 = Date.now();
    const r2 = await u.askUltron({ userId: HYOGA, username: 'Hyoga', channelId: 'voz:race4',
        mode: 'voice', speakerName: 'Hyoga', text: 'oi' },
        { env: { NVIDIA_API_KEY: 'x' }, fetch: hang, skipRate: true,
          timeoutMs: 50, log: () => {} });
    assert.equal(r2.ok, false);
    assert.match(r2.error, /timeout/);
    assert.ok(Date.now() - t0 < 500, 'teto total respeitado');
    assert.equal(signals.length, 3);
    assert.ok(signals.every(s => s.aborted));
});
