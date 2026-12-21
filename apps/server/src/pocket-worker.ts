import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = process.argv[2] ?? fileURLToPath(new URL("./pocket-assets", import.meta.url));
const require = createRequire(join(root, "bundle.json"));
// The native module is shipped alongside the Engine's Node runtime.
const sherpa = require("sherpa-onnx-node") as {
  OfflineTts: new (config: object) => { generate(input: object): { samples: Float32Array; sampleRate: number } };
  GenerationConfig: new (input: object) => unknown;
  readWave(path: string): { samples: Float32Array; sampleRate: number };
};
const modelFile = (name: string) => join(root, "model", name);
const voice = sherpa.readWave(modelFile("test_wavs/bria.wav"));
const tts = new sherpa.OfflineTts({
  model: {
    pocket: {
      lmFlow: modelFile("lm_flow.int8.onnx"), lmMain: modelFile("lm_main.int8.onnx"),
      encoder: modelFile("encoder.onnx"), decoder: modelFile("decoder.int8.onnx"),
      textConditioner: modelFile("text_conditioner.onnx"), vocabJson: modelFile("vocab.json"),
      tokenScoresJson: modelFile("token_scores.json"), voiceEmbeddingCacheCapacity: 1,
    },
    numThreads: 2, provider: "cpu", debug: false,
  },
  maxNumSentences: 1,
});
process.on("disconnect", () => process.exit(0));
process.on("message", (value: { text: string }) => {
  try {
    const audio = tts.generate({ text: value.text, generationConfig: new sherpa.GenerationConfig({
      speed: 1, referenceAudio: voice.samples, referenceSampleRate: voice.sampleRate,
      numSteps: 5, extra: { max_reference_audio_len: 12, seed: 42 },
    }) });
    if (audio.sampleRate !== 24_000 || !audio.samples.length || audio.samples.length > 24_000 * 30)
      throw new Error("invalid phrase length");
    const bytes = Buffer.alloc(audio.samples.length * 2);
    for (let i = 0; i < audio.samples.length; i++) {
      bytes.writeInt16LE(Math.round(Math.max(-1, Math.min(1, audio.samples[i]!)) * 32767), i * 2);
    }
    process.send?.(bytes);
  } catch {
    process.send?.(false);
  }
});
process.send?.("ready");
