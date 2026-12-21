import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const version = "1.13.8";
const model = "sherpa-onnx-pocket-tts-int8-2026-01-26";
const modelSha = "f4da7c7bd465f7b91e89191487fe90504396a51d6f0bcf94d0787633e2657293";
const briaSha = "4ff24b228cd0e44e9174689ce5c4aa8c00a570554aed39044cb76d9640e6896d";
const runtime = {
  "sherpa-onnx-node": "MsDMBdhLFTZ1GwvcGSSQhnS7g/EA8OMH6IYysCVUOM7j8Icty9KRc0E6YT1A5fWBsZwRfKOeh88QC95aRvS8ag==",
  "sherpa-onnx-linux-x64": "6plnhjagsSeTntCgnlag86hWbs/uZE9Crms1LgOb68/1nKsIQjMd+WG519m+aPwT6TrsBOiEMzrx41t8sL5L5g==",
  "sherpa-onnx-linux-arm64": "Tlg7a70b/Wge3OF8IgTHF9jhSVCsLyKQKhwc4BsJ5A+dL/SrFtGBjzuHp4XeLhiiOT7afCxX5PdSn/D4c8Lnuw==",
  "sherpa-onnx-darwin-arm64": "FPNgJMgnWVl/KhRTIhG3KL3A4Om63Rn4YKXc9/uHY7SzLcvqLJLc/h7UBWJwduXvv7K18t5NpxHR6XgXn4sjWw==",
  "sherpa-onnx-darwin-x64": "7BLRpjM6w4f9W46/nmkmq8lEKUayhebvcpslCVQ+6QN2uReYlZEMDZlSpXMjme+hUFrPfRz8P3UNq8ep/4d19g==",
  "sherpa-onnx-win-x64": "oZF1c9VPOKtMwn83Bboc5XSWL+76BRoyB3eUuVnCknBKxwSULZU2Foia9VHWzU+n4I12rPsP6z6H9Rp1hD9o8g==",
};
const modelFiles = ["LICENSE", "README.md", "lm_flow.int8.onnx", "lm_main.int8.onnx", "encoder.onnx",
  "decoder.int8.onnx", "text_conditioner.onnx", "vocab.json", "token_scores.json", "test_wavs/bria.wav"];

async function download(url, file, algorithm, encoding, digest) {
  const response = await fetch(url, { signal: AbortSignal.timeout(120_000) });
  if (!response.ok || !response.body) throw new Error(`Pocket asset download failed with HTTP ${response.status}`);
  await pipeline(response.body, createWriteStream(file, { flags: "wx" }));
  if (createHash(algorithm).update(await readFile(file)).digest(encoding) !== digest)
    throw new Error(`Pocket asset failed its integrity check: ${url}`);
}
function untar(file, target, members = []) {
  execFileSync("tar", ["-xf", file, "-C", target, "--strip-components", "1", ...members],
    { stdio: "inherit", windowsHide: true, timeout: 120_000 });
}
export async function stagePocketAssets(target, platform, arch, { qualification = false } = {}) {
  // The source names the example recording but does not document the speaker's
  // permission for downstream voice cloning. Until cleared, stage privately.
  if (!qualification) throw new Error("Bria redistribution and downstream voice-use terms require verification before packaging Pocket TTS.");
  const native = `sherpa-onnx-${platform === "win32" ? "win" : platform}-${arch}`;
  if (!runtime[native]) throw new Error(`Pocket TTS has no runtime pin for ${platform}-${arch}`);
  const temp = await mkdtemp(join(tmpdir(), "pocket-assets-"));
  try {
    await Promise.all([
      download(`https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/${model}.tar.bz2`,
        join(temp, "model.tar.bz2"), "sha256", "hex", modelSha),
      ...["sherpa-onnx-node", native].map(name => download(`https://registry.npmjs.org/${name}/-/${name}-${version}.tgz`,
        join(temp, name), "sha512", "base64", runtime[name])),
    ]);
    const modelDir = join(target, "model");
    await mkdir(modelDir, { recursive: true });
    untar(join(temp, "model.tar.bz2"), modelDir, modelFiles.map(file => `${model}/${file}`));
    if (createHash("sha256").update(await readFile(join(modelDir, "test_wavs/bria.wav"))).digest("hex") !== briaSha)
      throw new Error("Bria recording failed its integrity check.");
    for (const name of ["sherpa-onnx-node", native]) {
      const dest = join(target, "node_modules", name);
      await mkdir(dest, { recursive: true });
      untar(join(temp, name), dest);
    }
    const identity = { version, modelArchiveSha256: modelSha, briaSha256: briaSha,
      runtimeIntegrity: { "sherpa-onnx-node": runtime["sherpa-onnx-node"], [native]: runtime[native] } };
    await writeFile(join(target, "bundle.json"), JSON.stringify(identity, null, 2) + "\n");
    await writeFile(join(target, "ATTRIBUTION.txt"), [
      "Kyutai Pocket TTS model, CC-BY-4.0. ONNX conversion by KevinAHM. INT8 distribution by sherpa-onnx.",
      "https://huggingface.co/kyutai/pocket-tts",
      "sherpa-onnx runtime by its contributors, Apache-2.0. https://github.com/k2-fsa/sherpa-onnx",
      "Bria reference WAV repackaged by sherpa-onnx from Kyutai's delayed-streams-modeling repository.",
      "Original sample: MetaVoice, https://github.com/metavoiceio/metavoice-src/blob/11428f95eac92ce67b5e0026ea84c7bbd823b288/assets/bria.mp3",
      "Private qualification only. The sample's downstream voice-use permission remains unverified.",
    ].join("\n") + "\n");
    return identity;
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const target = process.argv[2];
  if (!target || process.argv[3] !== "--private-qualification")
    throw new Error("Usage: node packaging/pocket-assets.mjs <target> --private-qualification");
  await stagePocketAssets(target, process.platform, process.arch, { qualification: true });
}
