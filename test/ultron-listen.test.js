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

test('escuta: anti-eco enquanto ele fala e fala curta descartada', async () => {
    const echo = await listen.handleUtterance({
        guildId: 'g1', userId: HYOGA, packets: [Buffer.alloc(10)],
        session: { speaking: true }
    }, { decode: fakeDecode });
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
    assert.equal(text, 'acordou, ultron?');
});

test('STT: Fish sem escopo (403) cai pra NVIDIA', async () => {
    const urls = [];
    const fetchFn = async (url) => {
        urls.push(url);
        if (url.includes('fish')) return { ok: false, status: 403, json: async () => ({}) };
        return { ok: true, status: 200, json: async () => ({ text: 'oi ultron' }) };
    };
    const r = await listen.transcribe(listen.pcmToWav(Buffer.alloc(3200)), {
        env: { FISH_API_KEY: 'a', NVIDIA_API_KEY: 'b' }, fetch: fetchFn });
    assert.equal(r.provider, 'nvidia');
    assert.equal(r.text, 'oi ultron');
    assert.equal(urls.length, 2);
});

test('WAV: header RIFF 16kHz mono válido', () => {
    const wav = listen.pcmToWav(Buffer.alloc(32000));
    assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
    assert.equal(wav.readUInt32LE(24), 16000);
    assert.equal(wav.readUInt16LE(22), 1);
});
