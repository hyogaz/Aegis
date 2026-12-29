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
    assert.equal(bodies[0].model, 'z-ai/glm-5.3-flash');
    assert.equal(bodies[0].max_tokens, 220);
    assert.equal(bodies[0].temperature, 0.9);
    await u.askUltron({ userId: HYOGA, username: 'Hyoga', channelId: 'chat1', text: 'oi' },
        { env, fetch: fetchFn, skipRate: true });
    assert.equal(bodies[1].model, u.MODEL_CHAIN[0]); // chat não mudou
    assert.equal(bodies[1].max_tokens, 1200);
    assert.deepEqual(u.voiceModelChain({ NVIDIA_VOICE_MODEL: 'custom/x' })[0], 'custom/x');
});

test('latência IA voz: timeout do rápido cai pro próximo modelo', async () => {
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
    assert.deepEqual(models, [u.VOICE_MODEL_CHAIN[0], u.VOICE_MODEL_CHAIN[1]]);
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
