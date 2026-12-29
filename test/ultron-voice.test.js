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
            joinVoiceChannel: () => { calls.push('join'); return connection; },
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
    assert.ok(!deps.calls.includes('join')); // reaproveitou a conexão da música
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
