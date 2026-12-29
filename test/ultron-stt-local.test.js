'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const listen = require('../src/ultron-listen');
const local = require('../src/ultron-stt-local');
const quiet = { log: () => {}, logError: () => {} };

test('STT local é o principal; nuvem nem é chamada', async () => {
    let cloud = 0;
    const r = await listen.transcribe(listen.pcmToWav(Buffer.alloc(3200)), {
        env: { NVIDIA_API_KEY: 'x', FISH_API_KEY: 'y' },
        fetch: async () => { cloud++; throw new Error('não devia'); },
        localTranscribe: async () => 'oi ultron, tudo bem?',
        ...quiet });
    assert.equal(r.provider, 'local');
    assert.equal(r.text, 'oi Ultron, tudo bem?');
    assert.equal(cloud, 0);
});

test('STT local falhando/vazio cai pra NVIDIA reserva', async () => {
    const fetchFn = async () => ({ ok: true, status: 200, json: async () => ({ text: 'reserva ok' }) });
    const r1 = await listen.transcribe(listen.pcmToWav(Buffer.alloc(3200)), {
        env: { NVIDIA_API_KEY: 'x' }, fetch: fetchFn,
        localTranscribe: async () => { throw new Error('download do modelo falhou'); }, ...quiet });
    assert.equal(r1.provider, 'nvidia');
    const r2 = await listen.transcribe(listen.pcmToWav(Buffer.alloc(3200)), {
        env: { NVIDIA_API_KEY: 'x' }, fetch: fetchFn,
        localTranscribe: async () => '', ...quiet });
    assert.equal(r2.provider, 'nvidia');
});

test('modelo: tiny padrão, base via env, URLs HF certas', () => {
    assert.equal(local.modelName({}), 'tiny');
    assert.equal(local.modelName({ ULTRON_STT_MODEL: 'base' }), 'base');
    assert.equal(local.modelName({ ULTRON_STT_MODEL: 'lixo' }), 'tiny');
    assert.match(local.modelUrl('tiny', 'tiny-encoder.int8.onnx'),
        /huggingface\.co\/csukuangfj\/sherpa-onnx-whisper-tiny\/resolve\/main\/tiny-encoder\.int8\.onnx/);
    assert.match(local.modelDir({}), /data[/\\]whisper-tiny$/);
});

test('ensureModel baixa só o que falta e usa cache depois', async () => {
    local._resetForTest();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ultron-stt-'));
    let downloads = 0;
    const fetchFn = async () => { downloads++;
        return { ok: true, status: 200,
            body: (async function* () { yield Buffer.alloc(2048, 1); })() }; };
    const deps = { env: { ULTRON_STT_DIR: dir }, fetch: fetchFn, ...quiet };
    const r = await local.ensureModel(deps);
    assert.equal(r.model, 'tiny');
    assert.equal(downloads, 3);
    for (const f of local.MODELS.tiny.files) assert.ok(fs.existsSync(path.join(dir, f)), f);
    local._resetForTest();
    await local.ensureModel(deps);
    assert.equal(downloads, 3); // cache: nada baixa de novo
    local._resetForTest();
    fs.rmSync(dir, { recursive: true, force: true });
});

test('ensureModel: download falhando limpa cache pra tentar de novo', async () => {
    local._resetForTest();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ultron-stt-'));
    const deps = { env: { ULTRON_STT_DIR: dir }, ...quiet,
        fetch: async () => ({ ok: false, status: 503, body: null }) };
    await assert.rejects(local.ensureModel(deps), /download 503/);
    local._resetForTest();
    fs.rmSync(dir, { recursive: true, force: true });
});

test('wavToSamples: int16 -> float [-1,1]', () => {
    const pcm = Buffer.alloc(4);
    pcm.writeInt16LE(16384, 0); pcm.writeInt16LE(-32768, 2);
    const s = local.wavToSamples(listen.pcmToWav(pcm));
    assert.equal(s.length, 2);
    assert.ok(Math.abs(s[0] - 0.5) < 0.001);
    assert.equal(s[1], -1);
});

test('comando fuzzy: Whisper tiny erra "call", comando obedece', () => {
    assert.equal(listen.voiceCommand('Utou, sai daquela hora'), 'leave');
    assert.equal(listen.voiceCommand('sai da cala agora'), 'leave');
    assert.equal(listen.voiceCommand('sai daqui ultron'), 'leave');
    assert.equal(listen.voiceCommand('fica quieto aí'), 'quiet');
});

test('warmup local dispara ao entrar, sem bloquear', async () => {
    let warmed = 0;
    const session = {};
    const p = listen.warmupStt('g-local', session, {
        env: {}, warmupLocal: async () => { warmed++; }, ...quiet });
    assert.ok(p);
    await p;
    assert.equal(warmed, 1);
    assert.equal(listen.warmupStt('g-local', session, {
        env: {}, warmupLocal: async () => { warmed++; }, ...quiet }), null); // cooldown
});

test('cleanTranscript: alucinações e sem-conteúdo viram vazio', () => {
    for (const raw of ['[música]', 'Merci.', 'Obrigado por assistir!',
        'Legendas por Amara.org', '♪♪♪', 'hum...', 'e aí e aí e aí e aí',
        '[risos]', 'Thanks for watching']) {
        assert.equal(listen.cleanTranscript(raw), '', raw);
    }
    // Fala real curta não é filtrada.
    assert.equal(listen.cleanTranscript('obrigado, Ultron'), 'obrigado, Ultron');
    assert.equal(listen.cleanTranscript('sim, pode'), 'sim, pode');
});

test('cleanTranscript: nomes da casa corrigidos (fuzzy)', () => {
    assert.equal(
        listen.cleanTranscript('Utou, sai daquela hora. Depois a gente conversa'),
        'Ultron, sai da call agora. Depois a gente conversa');
    assert.equal(
        listen.cleanTranscript('Eu e o MIMAS estamos na Catedal jogando terraria, e entrar na Calco a gente.'),
        'Eu e o mimas estamos na Catedral jogando Terraria, e entrar na call a gente.');
    assert.equal(listen.cleanTranscript('O Tôn sai da Cala agora'),
        'Ultron sai da call agora');
    assert.equal(listen.cleanTranscript('ioga e mimos chegaram'),
        'Hyoga e mimas chegaram');
    // Palavra comum parecida não é mutilada.
    assert.equal(listen.cleanTranscript('a gente joga junto amanhã'),
        'a gente joga junto amanhã');
});

test('alucinação local não gasta nuvem nem chama IA', async () => {
    let cloud = 0;
    const r = await listen.transcribe(listen.pcmToWav(Buffer.alloc(3200)), {
        env: { NVIDIA_API_KEY: 'x', FISH_API_KEY: 'y' },
        fetch: async () => { cloud++; throw new Error('não devia'); },
        localTranscribe: async () => '[música] Merci',
        ...quiet });
    assert.equal(r.text, '');
    assert.equal(r.filtered, true);
    assert.equal(cloud, 0);
});
