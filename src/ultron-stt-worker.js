'use strict';
// Worker do STT local (sherpa-onnx + Whisper int8): decode síncrono
// de ~0,7s não pode travar o event loop do bot (música/heartbeat).
const { parentPort, workerData } = require('worker_threads');

let recognizer = null;
function ensureRecognizer() {
    if (recognizer) return recognizer;
    const sherpa = require('sherpa-onnx-node');
    const { model, dir } = workerData;
    recognizer = new sherpa.OfflineRecognizer({
        featConfig: { sampleRate: 16000, featureDim: 80 },
        modelConfig: {
            whisper: {
                encoder: `${dir}/${model}-encoder.int8.onnx`,
                decoder: `${dir}/${model}-decoder.int8.onnx`,
                language: 'pt', task: 'transcribe', tailPaddings: -1
            },
            tokens: `${dir}/${model}-tokens.txt`,
            numThreads: workerData.numThreads || 1,
            provider: 'cpu', debug: 0
        },
        // Greedy explícito (sem beam/timestamps): o mais barato em
        // CPU/RAM; sherpa Whisper não suporta prompt/hotwords, nomes
        // são corrigidos depois em cleanTranscript (ultron-listen).
        decodingMethod: 'greedy_search'
    });
    return recognizer;
}

parentPort.on('message', (msg) => {
    const t0 = Date.now();
    try {
        const rec = ensureRecognizer();
        const stream = rec.createStream();
        stream.acceptWaveform({ sampleRate: 16000, samples: msg.samples });
        rec.decode(stream);
        const text = rec.getResult(stream).text || '';
        parentPort.postMessage({ id: msg.id, ok: true, text, durationMs: Date.now() - t0 });
    } catch (err) {
        parentPort.postMessage({ id: msg.id, ok: false, error: err.message });
    }
});
