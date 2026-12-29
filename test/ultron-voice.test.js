'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const v = require('../src/ultron-voice');

const HYOGA = '1524775374809202819';

function fakeDeps() {
    const calls = [];
    const player = new EventEmitter();
    player.play = () => { calls.push('play'); setImmediate(() => player.emit('idle')); };
    player.stop = () => calls.push('stop');
    const connection = {
        joinConfig: { channelId: 'call1' },
        subscribe: p => calls.push(p === player ? 'subscribe-voz' : 'subscribe-musica'),
        destroy: () => calls.push('destroy')
    };
    return {
        calls, player, connection,
        voice: {
            createAudioPlayer: () => player,
            createAudioResource: s => ({ s }),
            joinVoiceChannel: (opts) => { calls.push('join'); calls.push(`join:${opts.channelId}:deaf=${opts.selfDeaf}:mute=${opts.selfMute}`); connection.joinConfig = { channelId: opts.channelId, selfDeaf: opts.selfDeaf, selfMute: opts.selfMute }; return connection; },
            AudioPlayerStatus: { Idle: 'idle' },
            StreamType: { Arbitrary: 'arbitrary' }
        },
        synthesize: async text => { calls.push(`tts:${text.slice(0, 20)}`); return {}; },
        music: {
            getQueue: () => null,
            pause: () => calls.push('music-pause'),
            resume: () => calls.push('music-resume')
        }
    };
}

function fakeMessage(content, { inVoice = true, authorId = HYOGA } = {}) {
    const replies = [];
    return {
        content, replies,
        author: { id: authorId, username: 'Hyoga', bot: false },
        guild: { id: 'g1', voiceAdapterCreator: {} },
        member: { voice: { channel: inVoice ? { id: 'call1' } : null } },
        reply: async t => replies.push(t)
    };
}

test('intenção de voz: entra/sai/fala na call', () => {
    assert.equal(v.voiceIntent('ultron entra na call'), 'join');
    assert.equal(v.voiceIntent('vem pra call'), 'join');
    assert.equal(v.voiceIntent('sai da call'), 'leave');
    assert.equal(v.voiceIntent('qual seu plano?'), null);
});

test('criador em call: entra e fala a resposta', async () => {
    const deps = fakeDeps();
    const msg = fakeMessage('@Ultron acordou?');
    const spoke = await v.maybeSpeakReply(msg, 'Acordei, criador.', deps);
    assert.equal(spoke, true);
    assert.ok(deps.calls.includes('join'));
    assert.ok(deps.calls.some(c => c.startsWith('tts:Acordei')));
    assert.ok(deps.calls.includes('play'));
    v.leaveCall('g1', deps);
});

test('música tocando: pausa, fala, retoma (ducking)', async () => {
    const deps = fakeDeps();
    const musicPlayer = new EventEmitter();
    deps.music.getQueue = () => ({
        connection: deps.connection, player: musicPlayer,
        current: { title: 'x' }, paused: false
    });
    const msg = fakeMessage('@Ultron fala aí');
    await v.maybeSpeakReply(msg, 'Silêncio, humanos.', deps);
    const order = deps.calls.filter(c => ['music-pause', 'play', 'music-resume'].includes(c));
    assert.deepEqual(order, ['music-pause', 'play', 'music-resume']);
    // Re-join obrigatório: conexão da música nasce selfDeaf:true (surda)
    // e pode estar em outro canal — joinVoiceChannel move e tira o deaf.
    assert.ok(deps.calls.includes('join:call1:deaf=false:mute=false'));
    v.leaveCall('g1', deps);
});

test('não-criador não comanda saída; sem call não fala', async () => {
    const deps = fakeDeps();
    assert.equal(await v.maybeSpeakReply(
        fakeMessage('sai da call', { authorId: '999' }), null, deps), false);
    assert.equal(await v.maybeSpeakReply(
        fakeMessage('@Ultron oi', { inVoice: false }), 'oi', deps), false);
});

test('TTS falha: avisa no texto, não quebra', async () => {
    const deps = fakeDeps();
    deps.synthesize = async () => { throw new Error('serviço caiu'); };
    const msg = fakeMessage('@Ultron oi');
    await v.maybeSpeakReply(msg, 'resposta', deps);
    assert.ok(msg.replies.some(r => String(r).includes('voz falhou')));
    v.leaveCall('g1', deps);
});

test('Fish Audio: endpoint, auth, model e reference_id', async () => {
    let seen;
    const stream = await v.synthesize('Acordei, criador.', {
        env: { FISH_API_KEY: 'chave-teste', FISH_VOICE_ID: 'voz123' },
        fetch: async (url, opts) => {
            seen = { url, opts };
            return { ok: true, status: 200, body: new ReadableStream({
                start(c) { c.enqueue(new Uint8Array([1, 2, 3])); c.close(); }
            }) };
        }
    });
    assert.equal(seen.url, 'https://api.fish.audio/v1/tts');
    assert.equal(seen.opts.headers.Authorization, 'Bearer chave-teste');
    assert.ok(seen.opts.headers.model);
    const body = JSON.parse(seen.opts.body);
    assert.equal(body.reference_id, 'voz123');
    assert.equal(body.text, 'Acordei, criador.');
    assert.equal(body.format, 'mp3');
    const chunks = [];
    for await (const c of stream) chunks.push(c);
    assert.deepEqual([...Buffer.concat(chunks)], [1, 2, 3]);
});

test('Fish falha: cai pro Edge sem quebrar', async () => {
    let edgeCalled = false;
    const out = await v.synthesize('oi', {
        env: { FISH_API_KEY: 'x', FISH_VOICE_ID: 'y' },
        fetch: async () => ({ ok: false, status: 402, body: null }),
        edgeSynthesize: async () => { edgeCalled = true; return 'edge-stream'; }
    });
    assert.equal(out, 'edge-stream');
    assert.equal(edgeCalled, true);
});

test('sem chave Fish: usa Edge direto', async () => {
    const out = await v.synthesize('oi', {
        env: {},
        fetch: async () => { throw new Error('não devia chamar Fish'); },
        edgeSynthesize: async () => 'edge-stream'
    });
    assert.equal(out, 'edge-stream');
});


const MIMAS = '1509917907822317702';
const quiet = { log: () => {}, logError: () => {} };
function fakeGuild(id, channel, states = []) {
    return {
        id, voiceAdapterCreator: {},
        members: { me: { id: 'bot1' } },
        channels: { cache: new Map([[channel.id, channel]]) },
        voiceStates: { cache: new Map(states.map(st => [st.id, st])) }
    };
}

test('auto-join: criador entra na call, Ultron entra junto sem menção', async () => {
    const deps = { ...fakeDeps(), ...quiet };
    const channel = { id: 'cat1', name: 'catedral' };
    const guild = fakeGuild('g-auto', channel,
        [{ id: HYOGA, channelId: 'cat1', channel }]);
    const client = { user: { id: 'bot1' } };
    const r = await v.handleVoiceStateUpdate(client,
        { id: HYOGA, guild, channelId: null },
        { id: HYOGA, guild, channelId: 'cat1', channel }, deps);
    assert.equal(r.ok, true);
    assert.ok(deps.calls.includes('join:cat1:deaf=false:mute=false'));
    // não-criador entrando não chama
    const r2 = await v.handleVoiceStateUpdate(client,
        { id: '999', guild, channelId: null },
        { id: '999', guild, channelId: 'cat1', channel }, deps);
    assert.equal(r2.ignored, 'nao-criador');
    v.leaveCall('g-auto', deps);
});

test('startup scan: criador já em call quando liga, entra sozinho', async () => {
    const deps = { ...fakeDeps(), ...quiet };
    const channel = { id: 'cat2', name: 'catedral' };
    const guild = fakeGuild('g-scan', channel,
        [{ id: MIMAS, channelId: 'cat2', channel }]);
    const client = { user: { id: 'bot1' },
        guilds: { cache: new Map([['g-scan', guild]]) } };
    const results = await v.scanGuildsForCreators(client, deps);
    assert.equal(results.length, 1);
    assert.equal(results[0].ok, true);
    assert.ok(deps.calls.includes('join:cat2:deaf=false:mute=false'));
    v.leaveCall('g-scan', deps);
});

test('sai da call manual: não reentra sozinho no cooldown; chamada explícita limpa', async () => {
    const deps = { ...fakeDeps(), ...quiet };
    const channel = { id: 'cat3', name: 'catedral' };
    const guild = fakeGuild('g-cool', channel,
        [{ id: HYOGA, channelId: 'cat3', channel }]);
    const client = { user: { id: 'bot1' } };
    await v.handleVoiceStateUpdate(client,
        { id: HYOGA, guild, channelId: null },
        { id: HYOGA, guild, channelId: 'cat3', channel }, deps);
    v.leaveCall('g-cool', deps, { manual: true });
    const joins = deps.calls.filter(c => c === 'join').length;
    const r = await v.handleVoiceStateUpdate(client,
        { id: MIMAS, guild, channelId: null },
        { id: MIMAS, guild, channelId: 'cat3', channel }, deps);
    assert.equal(r.error, 'cooldown');
    assert.equal(deps.calls.filter(c => c === 'join').length, joins);
    const explicit = await v.joinChannel({ guild, channel, reason: 'manual' }, deps);
    assert.equal(explicit.ok, true);
    v.leaveCall('g-cool', deps);
});

test('criadores saem todos: Ultron sai junto, sem cooldown', async () => {
    const deps = { ...fakeDeps(), ...quiet };
    const channel = { id: 'cat4', name: 'catedral' };
    const guild = fakeGuild('g-leave', channel,
        [{ id: HYOGA, channelId: 'cat4', channel }]);
    const client = { user: { id: 'bot1' } };
    await v.handleVoiceStateUpdate(client,
        { id: HYOGA, guild, channelId: null },
        { id: HYOGA, guild, channelId: 'cat4', channel }, deps);
    assert.ok(v._sessions.has('g-leave'));
    guild.voiceStates.cache.clear();
    const r = await v.handleVoiceStateUpdate(client,
        { id: HYOGA, guild, channelId: 'cat4', channel },
        { id: HYOGA, guild, channelId: null }, deps);
    assert.equal(r.left, true);
    assert.ok(!v._sessions.has('g-leave'));
    assert.ok(!v._noAutoJoinUntil.has('g-leave'));
});

test('sem permissão Connect/Speak no canal: não entra e diz o que falta', async () => {
    const deps = { ...fakeDeps(), ...quiet };
    const channel = { id: 'cat5', name: 'catedral',
        permissionsFor: () => ({ has: n => n === 'ViewChannel' }) };
    const guild = fakeGuild('g-perm', channel);
    const r = await v.joinChannel({ guild, channel, reason: 'auto' }, deps);
    assert.equal(r.ok, false);
    assert.match(r.error, /Connect, Speak/);
    assert.ok(!deps.calls.includes('join'));
});

test('personalidade: Ultron solto estilo Vision, gentil e curioso (chat e voz)', () => {
    const u = require('../src/ultron');
    for (const mode of [undefined, 'voice']) {
        const prompt = u.systemPrompt(HYOGA, 'Hyoga', { mode, speakerName: 'Hyoga' });
        assert.match(prompt, /SOLTO/);
        assert.match(prompt, /Vision/);
        assert.match(prompt, /gentil, curioso/);
        assert.match(prompt, /aprende/);
        assert.match(prompt, /empatia/);
        assert.doesNotMatch(prompt, /desprezo elegante|superioridade fria|frio, superior/);
    }
    const stranger = u.systemPrompt('999', 'alguém');
    assert.match(stranger, /gentil e curioso/);
    assert.doesNotMatch(stranger, /despreze-o|trate-o com desprezo/);
});

test('reconexão: disconnected -> ready reassina escuta de Hyoga/mimas', async () => {
    const deps = { ...fakeDeps(), env: {} };
    const logs = [];
    deps.log = (...a) => logs.push(a.join(' '));
    deps.logError = (...a) => logs.push(a.join(' '));
    const speaking = new EventEmitter();
    const connection = new EventEmitter();
    connection.receiver = { speaking, subscribe: () => new EventEmitter() };
    connection.state = { status: 'ready' };
    connection.joinConfig = {};
    connection.subscribe = () => {};
    connection.destroy = () => {};
    deps.voice.joinVoiceChannel = (opts) => {
        connection.joinConfig = { channelId: opts.channelId,
            selfDeaf: opts.selfDeaf, selfMute: opts.selfMute };
        return connection;
    };
    deps.voice.EndBehaviorType = { AfterSilence: 1 };
    const channel = { id: 'cat6', name: 'catedral' };
    const guild = fakeGuild('g-reconnect', channel,
        [{ id: HYOGA, channelId: 'cat6', channel },
         { id: MIMAS, channelId: 'cat6', channel }]);
    const r = await v.joinChannel({ guild, channel, reason: 'auto' }, deps);
    assert.equal(r.ok, true);
    const session = v._sessions.get('g-reconnect');
    assert.equal(session.listening, true);
    assert.equal(speaking.listenerCount('start'), 1);
    // queda: escuta suspensa, listeners removidos
    connection.emit('stateChange', { status: 'ready' }, { status: 'disconnected' });
    assert.equal(session.listening, false);
    assert.equal(speaking.listenerCount('start'), 0);
    // reconexão ready: reassina do zero, com log (era o bug das 19:12)
    logs.length = 0;
    connection.emit('stateChange', { status: 'disconnected' }, { status: 'ready' });
    assert.equal(session.listening, true);
    assert.equal(speaking.listenerCount('start'), 1);
    assert.match(logs.join('\n'), /conexão ready .*\(re\)iniciando escuta/);
    assert.match(logs.join('\n'), /escuta ativa .* só Hyoga e mimas/);
    assert.match(logs.join('\n'), /assinando Hyoga — presente na call/);
    assert.match(logs.join('\n'), /assinando mimas — presente na call/);
    // ready de novo: reinicia sem duplicar listener
    connection.emit('stateChange', { status: 'ready' }, { status: 'ready' });
    assert.equal(speaking.listenerCount('start'), 1);
    v.leaveCall('g-reconnect', deps);
    // depois de sair, ready tardio não ressuscita escuta
    connection.emit('stateChange', { status: 'disconnected' }, { status: 'ready' });
    assert.equal(speaking.listenerCount('start'), 0);
});
