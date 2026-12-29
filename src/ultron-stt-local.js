'use strict';
// STT LOCAL offline do Ultron: sherpa-onnx (prebuilt, sem compilar —
// install-scripts do Wispbyte são bloqueados) + Whisper int8.
// Hospedado morreu ao vivo: NVIDIA NVCF HTTP 504 (função só gRPC),
// Fish ASR 402 sem crédito. Local é o principal; nuvem é reserva.
//
// Modelo padrão tiny (~100MB em disco, RSS do processo ~300MB,
// ~0,7s por fala curta na VM): cabe no Wispbyte. base (~154MB,
// RSS ~440MB) só via ULTRON_STT_MODEL=base se houver RAM.
// SenseVoice não tem pt; vosk npm exige build nativo; transformers.js
// baixa binário em postinstall (bloqueado). Por isso sherpa+Whisper.
//
// Modelo baixa sob demanda pra data/whisper-<modelo>/ com cache;
// falha de download loga claro e a nuvem assume. ULTRON_STT_LOCAL=0
// desliga. Decode roda em worker thread (não trava música/heartbeat).

const fs = require('fs');
const path = require('path');

const MODELS = {
    tiny: { files: ['tiny-encoder.int8.onnx', 'tiny-decoder.int8.onnx', 'tiny-tokens.txt'] },
    base: { files: ['base-encoder.int8.onnx', 'base-decoder.int8.onnx', 'base-tokens.txt'] }
};

function log(deps, ...args) { (deps.log || console.log)('[ULTRON-STT-LOCAL]', ...args); }

function modelName(env) {
    const m = String(env.ULTRON_STT_MODEL || 'tiny').toLowerCase();
    return MODELS[m] ? m : 'tiny';
}
function modelDir(env) {
    return env.ULTRON_STT_DIR ||
        path.join(process.cwd(), 'data', `whisper-${modelName(env)}`);
}
function modelUrl(model, file) {
    return `https://huggingface.co/csukuangfj/sherpa-onnx-whisper-${model}/resolve/main/${file}`;
}

async function downloadFile(url, dest, deps) {
    const fetchFn = deps.fetch || globalThis.fetch;
    const res = await fetchFn(url, { signal: AbortSignal.timeout(deps.downloadTimeoutMs || 600000) });
    if (!res.ok || !res.body) throw new Error(`download ${res.status} de ${url}`);
    const part = `${dest}.part`;
    const out = fs.createWriteStream(part);
    let bytes = 0;
    for await (const chunk of res.body) { bytes += chunk.length; out.write(chunk); }
    await new Promise((resolve, reject) => out.end(err => err ? reject(err) : resolve()));
    if (bytes < 1024) { fs.rmSync(part, { force: true }); throw new Error(`download vazio de ${url}`); }
    fs.renameSync(part, dest);
    return bytes;
}

// Garante os 3 arquivos do modelo; baixa o que falta. Uma vez só
// (promise cacheada); falha limpa o cache pra tentar de novo depois.
let ensurePromise = null;
function ensureModel(deps = {}) {
    if (deps.ensureModel) return deps.ensureModel(deps);
    if (ensurePromise) return ensurePromise;
    const env = deps.env || process.env;
    const model = modelName(env);
    const dir = modelDir(env);
    ensurePromise = (async () => {
        fs.mkdirSync(dir, { recursive: true });
        for (const file of MODELS[model].files) {
            const dest = path.join(dir, file);
            if (fs.existsSync(dest) && fs.statSync(dest).size > 1024) continue;
            log(deps, `baixando modelo Whisper ${model}: ${file}...`);
            const t0 = Date.now();
            const bytes = await downloadFile(modelUrl(model, file), dest, deps);
            log(deps, `${file} ok (${(bytes / 1048576).toFixed(1)}MB em ${Date.now() - t0}ms)`);
        }
        log(deps, `modelo Whisper ${model} pronto em ${dir}`);
        return { model, dir };
    })().catch(err => { ensurePromise = null; throw err; });
    return ensurePromise;
}

// Worker singleton + fila serial (uma transcrição por vez, RAM baixa).
let worker = null;
let nextId = 1;
const pending = new Map();
let queue = Promise.resolve();

function getWorker(model, dir, deps) {
    if (worker) return worker;
    const { Worker } = deps.Worker ? { Worker: deps.Worker } : require('worker_threads');
    worker = new Worker(path.join(__dirname, 'ultron-stt-worker.js'), {
        // Host tem 1 CPU: 2 threads só disputam o mesmo núcleo
        // (sherpa até capa sozinho com warning). Padrão 1.
        workerData: { model, dir, numThreads: Number((deps.env || process.env).ULTRON_STT_THREADS) || 1 }
    });
    worker.on('message', (msg) => {
        const entry = pending.get(msg.id);
        if (!entry) return;
        if (msg.ok) entry.resolve(msg);
        else entry.reject(new Error(`STT local: ${msg.error}`));
    });
    const onDead = (err) => {
        for (const entry of pending.values()) entry.reject(err);
        pending.clear();
        worker = null; // próxima fala sobe worker novo
    };
    worker.on('error', err => onDead(new Error(`worker STT local caiu: ${err.message}`)));
    worker.on('exit', code => { if (code !== 0) onDead(new Error(`worker STT local saiu (código ${code})`)); });
    worker.unref?.(); // idle não segura o processo; pending faz ref()
    return worker;
}

// WAV 16kHz mono int16 (header 44) -> Float32Array [-1,1]
function wavToSamples(wav) {
    const n = Math.floor((wav.length - 44) / 2);
    const samples = new Float32Array(Math.max(0, n));
    for (let i = 0; i < samples.length; i++) samples[i] = wav.readInt16LE(44 + i * 2) / 32768;
    return samples;
}

async function transcribeLocal(wav, deps = {}) {
    const env = deps.env || process.env;
    if (env.ULTRON_STT_LOCAL === '0') throw new Error('STT local desligado (ULTRON_STT_LOCAL=0)');
    const { model, dir } = await ensureModel(deps);
    const samples = wavToSamples(wav);
    const run = () => new Promise((resolve, reject) => {
        const id = nextId++;
        const timer = setTimeout(() => {
            pending.delete(id);
            reject(new Error('STT local timeout (60s)'));
        }, deps.timeoutMs || 60000);
        timer.unref?.();
        const w = getWorker(model, dir, deps);
        w.ref?.();
        const done = () => { clearTimeout(timer); if (!pending.size) w.unref?.(); };
        pending.set(id, {
            resolve: v => { pending.delete(id); done(); resolve(v); },
            reject: e => { pending.delete(id); done(); reject(e); }
        });
        try {
            w.postMessage({ id, samples }, [samples.buffer]);
        } catch (err) {
            pending.delete(id); clearTimeout(timer); reject(err);
        }
    });
    queue = queue.then(run, run);
    const result = await queue;
    return String(result.text || '').replace(/\s+/g, ' ').trim();
}

// Warmup ao entrar na call: baixa modelo (1ª vez) e carrega o
// recognizer transcrevendo silêncio, em background.
function warmupLocal(deps = {}) {
    const silence = Buffer.alloc(44 + 16000);
    silence.write('RIFF', 0); silence.writeUInt32LE(36 + 16000, 4);
    silence.write('WAVEfmt ', 8); silence.writeUInt32LE(16, 16);
    silence.writeUInt16LE(1, 20); silence.writeUInt16LE(1, 22);
    silence.writeUInt32LE(16000, 24); silence.writeUInt32LE(32000, 28);
    silence.writeUInt16LE(2, 32); silence.writeUInt16LE(16, 34);
    silence.write('data', 36); silence.writeUInt32LE(16000, 40);
    const t0 = Date.now();
    log(deps, 'warmup STT local disparado em background');
    return transcribeLocal(silence, deps)
        .then(() => log(deps, `warmup STT local ok em ${Date.now() - t0}ms — modelo carregado`))
        .catch(err => log(deps,
            `warmup STT local falhou em ${Date.now() - t0}ms: ${err.message} (nuvem é a reserva)`));
}

function _resetForTest() { ensurePromise = null; worker = null; pending.clear(); queue = Promise.resolve(); }

module.exports = {
    MODELS, modelName, modelDir, modelUrl, ensureModel,
    wavToSamples, transcribeLocal, warmupLocal, _resetForTest
};
