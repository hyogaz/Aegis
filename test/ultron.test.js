'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const u = require('../src/ultron');

const SALABIM = '1524775374809202819';
const MIMAS = '1509917907822317702';

function mockFetch(capture, reply = 'Humanos. Sempre tão previsíveis.') {
    return async (url, opts) => {
        capture.url = url;
        capture.headers = opts.headers;
        capture.body = JSON.parse(opts.body);
        return {
            ok: true,
            status: 200,
            json: async () => ({ choices: [{ message: { content: reply } }] })
        };
    };
}

test('trigger: menção e nome Ultron, sem slash', () => {
    assert.equal(u.detectTrigger('oi gente', '999'), null);
    assert.equal(u.detectTrigger('<@999> quem é você?', '999').text, 'quem é você?');
    assert.equal(u.detectTrigger('Ultron, acorde', '999').text, 'acorde');
    assert.equal(u.detectTrigger('ultron', '999').text, 'Fale.');
    assert.equal(u.detectTrigger('o gael sumiu', '999'), null);
});

test('prompt: criadores reconhecidos, outros não', () => {
    assert.match(u.systemPrompt(SALABIM, 'salabim'), /Hyoga, um dos seus dois criadores/);
    assert.match(u.systemPrompt(MIMAS, 'mingal_noix'), /mimas, um dos seus dois criadores/);
    assert.match(u.systemPrompt('111', 'ze'), /não é seu criador/);
    assert.match(u.systemPrompt(SALABIM), /Nunca ameace/);
    assert.ok(u.isCreator(SALABIM) && u.isCreator(MIMAS) && !u.isCreator('111'));
});

test('sem chave: erro honesto, sem chamar a API', async () => {
    let called = false;
    const r = await u.askUltron(
        { userId: '1', channelId: 'c', text: 'oi' },
        { env: {}, fetch: async () => { called = true; } }
    );
    assert.equal(r.ok, false);
    assert.match(r.error, /núcleo ainda não foi ligado/);
    assert.equal(called, false);
});

test('mock NVIDIA: endpoint, modelo, auth e memória', async () => {
    const cap = {};
    const env = { NVIDIA_API_KEY: 'nvapi-teste-falso' };
    const r1 = await u.askUltron(
        { userId: SALABIM, username: 'salabim', channelId: 'geral', text: 'acordou?' },
        { env, fetch: mockFetch(cap, 'Acordei, criador.') }
    );
    assert.equal(r1.ok, true);
    assert.equal(r1.reply, 'Acordei, criador.');
    assert.equal(cap.url, 'https://integrate.api.nvidia.com/v1/chat/completions');
    assert.equal(cap.headers.Authorization, 'Bearer nvapi-teste-falso');
    assert.equal(cap.body.model, 'nvidia/nemotron-3.5-lightning-30b-a3b');
    assert.match(cap.body.messages[0].content, /Você é Ultron/);
    // segunda pergunta carrega a memória curta
    const cap2 = {};
    await u.askUltron(
        { userId: SALABIM, username: 'salabim', channelId: 'geral', text: 'e agora?' },
        { env, fetch: mockFetch(cap2) }
    );
    assert.equal(cap2.body.messages.length, 4); // system + user + assistant + user
});

test('erro da API e timeout viram resposta honesta', async () => {
    const env = { NVIDIA_API_KEY: 'x' };
    const r = await u.askUltron(
        { userId: '2', channelId: 'c', text: 'oi' },
        { env, fetch: async () => ({ ok: false, status: 429, json: async () => ({}) }) }
    );
    assert.match(r.error, /429/);
    const slow = await u.askUltron(
        { userId: '3', channelId: 'c', text: 'oi' },
        {
            env, timeoutMs: 10,
            fetch: (url, opts) => new Promise((_, reject) => {
                opts.signal.addEventListener('abort', () => {
                    const e = new Error('aborted'); e.name = 'AbortError'; reject(e);
                });
            })
        }
    );
    assert.match(slow.error, /timeout/i);
});

test('rate limit por usuário', async () => {
    const env = { NVIDIA_API_KEY: 'x' };
    const fetch = mockFetch({});
    let last;
    for (let i = 0; i < 6; i++) {
        last = await u.askUltron({ userId: 'spam', channelId: 'c', text: 'oi' }, { env, fetch });
    }
    assert.equal(last.ok, false);
    assert.match(last.error, /muita mensagem de uma vez/);
});

test('loading: gira frames no geral e troca pela confirmação, uma vez', async () => {
    const edits = [];
    const sent = [];
    const channel = {
        name: 'geral',
        isTextBased: () => true,
        send: async payload => {
            sent.push(payload);
            return { edit: async p => { edits.push(p); } };
        }
    };
    const guild = {
        name: 'Ꝭĝatum',
        channels: { cache: new Map([['1', channel]]) }
    };
    const client = { guilds: { cache: new Map([['g1', guild]]) } };
    const marker = require('node:os').tmpdir() + '/ultron-test-marker.json';
    require('node:fs').rmSync(marker, { force: true });
    const r = await u.announceUpdate(client, {
        env: { SOURCE_GUILD_ID: 'g1' }, markerPath: marker,
        frames: 4, frameMs: 1, sleep: async () => {}
    });
    assert.equal(r.ok, true);
    assert.match(sent[0].embeds[0].title, /Me atualizando/);
    assert.equal(edits.length, 5); // 4 frames + confirmação
    assert.match(edits[0].embeds[0].title, /◓/);
    assert.match(edits.at(-1).embeds[0].title, /Ultron online/);
    const again = await u.announceUpdate(client, {
        env: { SOURCE_GUILD_ID: 'g1' }, markerPath: marker, sleep: async () => {}
    });
    assert.equal(again.skipped, true);
});

test('rename: nickname Ultron em cada guild', async () => {
    let nick = null;
    const guild = {
        name: 'Ꝭĝatum',
        members: {
            me: { nickname: 'Gael', setNickname: async n => { nick = n; } },
            fetchMe: async () => guild.members.me
        }
    };
    const client = { guilds: { cache: new Map([['g', guild]]) } };
    const r = await u.renameInGuilds(client);
    assert.equal(nick, 'Ultron');
    assert.equal(r[0].ok, true);
});

test('fallback: 410 no primeiro modelo, sucesso no segundo', async () => {
    const models = [];
    const env = { NVIDIA_API_KEY: 'x' };
    const fetch = async (url, opts) => {
        const model = JSON.parse(opts.body).model;
        models.push(model);
        if (models.length === 1) return { ok: false, status: 410, json: async () => ({}) };
        return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: 'Voltei.' } }] }) };
    };
    const r = await u.askUltron({ userId: 'fb1', channelId: 'c', text: 'oi' }, { env, fetch });
    assert.equal(r.ok, true);
    assert.equal(r.reply, 'Voltei.');
    assert.deepEqual(models, [u.MODEL_CHAIN[0], u.MODEL_CHAIN[1]]);
    assert.equal(r.model, u.MODEL_CHAIN[1]);
});

test('fallback: NVIDIA_MODEL do dono primeiro, 404 cai pro padrão', async () => {
    const models = [];
    const env = { NVIDIA_API_KEY: 'x', NVIDIA_MODEL: 'modelo/do-dono' };
    const fetch = async (url, opts) => {
        models.push(JSON.parse(opts.body).model);
        if (models.length === 1) return { ok: false, status: 404, json: async () => ({}) };
        return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: 'ok' } }] }) };
    };
    const r = await u.askUltron({ userId: 'fb2', channelId: 'c', text: 'oi' }, { env, fetch });
    assert.equal(r.ok, true);
    assert.deepEqual(models, ['modelo/do-dono', u.DEFAULT_MODEL]);
});

test('fallback: todos 410/404, erro honesto', async () => {
    let calls = 0;
    const env = { NVIDIA_API_KEY: 'x' };
    const fetch = async () => { calls++; return { ok: false, status: calls % 2 ? 410 : 404, json: async () => ({}) }; };
    const r = await u.askUltron({ userId: 'fb3', channelId: 'c', text: 'oi' }, { env, fetch });
    assert.equal(r.ok, false);
    assert.equal(calls, u.MODEL_CHAIN.length);
    assert.match(r.error, /Todos os modelos caíram/);
});
