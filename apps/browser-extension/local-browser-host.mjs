#!/usr/bin/env node
import { spawn } from "node:child_process";
import { createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import {
  chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync,
  readSync, realpathSync, rmSync, writeFileSync,
} from "node:fs";
import { homedir, hostname } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const name = "org.ponderosa.local_browser";
const root = path.join(homedir(), ".local/state/ponderosa-local-browser");
const keyFile = path.join(root, "signing-key.pem");
const manifestFile = path.join(root, `${name}.json`);
const chrome = "/usr/bin/google-chrome-stable";

function privateDirectory(directory) {
  const info = lstatSync(directory);
  if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077)) {
    throw new Error("Ponderosa's local browser directory must be private.");
  }
}

function browserStart(pid) {
  return readFileSync(`/proc/${pid}/stat`, "utf8").split(") ").at(-1).split(" ")[19];
}

function readExactly(size) {
  const bytes = Buffer.alloc(size);
  for (let offset = 0; offset < size;) {
    const n = readSync(0, bytes, offset, size - offset);
    if (!n) throw new Error("Incomplete native browser message.");
    offset += n;
  }
  return bytes;
}

function proof(caller) {
  if (!JSON.parse(readFileSync(manifestFile, "utf8")).allowed_origins.includes(caller)) throw new Error("Unexpected browser extension.");
  privateDirectory(root);
  const pid = process.ppid;
  const started = browserStart(pid);
  const profile = readFileSync(path.join(root, `launch-${pid}-${started}`), "utf8");
  if (!profile || path.dirname(profile) !== root || !/^chrome-[0-9A-Za-z]+$/.test(path.basename(profile))) {
    throw new Error("Open Chrome with the Ponderosa local browser launcher.");
  }
  privateDirectory(profile);
  const expectedChrome = path.join(path.dirname(realpathSync(chrome)), "chrome");
  if (realpathSync(profile) !== profile || realpathSync(`/proc/${pid}/exe`) !== expectedChrome ||
      readlinkSync(path.join(profile, "SingletonLock")) !== `${hostname()}-${pid}`) {
    throw new Error("Chrome's isolated profile could not be verified.");
  }

  const length = readExactly(4).readUInt32LE();
  if (length < 2 || length > 2048) throw new Error("Invalid native browser message size.");
  const { origin, code } = JSON.parse(readExactly(length).toString("utf8"));
  if (typeof origin !== "string" || !origin.startsWith("https://") || new URL(origin).origin !== origin ||
      typeof code !== "string" || !/^[A-Za-z0-9_-]{32}$/.test(code)) throw new Error("Invalid pairing request.");

  // A launched profile may belong to only one Chat, even if pairing fails after signing.
  writeFileSync(path.join(profile, ".ponderosa-paired"), "", { flag: "wx", mode: 0o600 });
  const bytes = Buffer.from(JSON.stringify(["ponderosa-local-browser-v1", origin, code]));
  return { proof: sign(null, bytes, readFileSync(keyFile)).toString("base64url") };
}

function setup(extensionId) {
  if (!/^[a-p]{32}$/.test(extensionId ?? "")) throw new Error("Supply the extension ID shown in chrome://extensions.");
  mkdirSync(root, { recursive: true, mode: 0o700 });
  privateDirectory(root);
  if (!existsSync(keyFile)) {
    const { privateKey } = generateKeyPairSync("ed25519");
    writeFileSync(keyFile, privateKey.export({ format: "pem", type: "pkcs8" }), { flag: "wx", mode: 0o600 });
  }
  const script = fileURLToPath(import.meta.url);
  // Chrome executes the manifest path directly.
  chmodSync(script, 0o700);
  writeFileSync(manifestFile, JSON.stringify({
    name, description: "Ponderosa isolated Chrome pairing", path: script, type: "stdio",
    allowed_origins: [`chrome-extension://${extensionId}/`],
  }), { mode: 0o600 });
}

async function launch() {
  privateDirectory(root);
  if (!existsSync(keyFile) || !existsSync(manifestFile)) throw new Error("Run setup before launching Ponderosa's local Chrome.");
  const profile = mkdtempSync(path.join(root, "chrome-"));
  const profileManifests = path.join(profile, "NativeMessagingHosts");
  mkdirSync(profileManifests, { mode: 0o700 });
  copyFileSync(manifestFile, path.join(profileManifests, `${name}.json`));
  const child = spawn(chrome, [`--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "about:blank"], { stdio: "ignore" });
  let receipt, launchError;
  try {
    await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", code => {
        if (launchError) reject(launchError);
        else if (code === 0) resolve();
        else reject(new Error("Isolated Chrome exited unsuccessfully."));
      });
      child.once("spawn", () => {
        try {
          const file = path.join(root, `launch-${child.pid}-${browserStart(child.pid)}`);
          writeFileSync(file, profile, { mode: 0o600, flag: "wx" });
          receipt = file;
        } catch (error) {
          launchError = error;
          child.kill();
        }
      });
    });
  } finally {
    if (receipt) rmSync(receipt, { force: true });
    rmSync(profile, { recursive: true, force: true });
  }
}

const [command, value] = process.argv.slice(2);
if (process.platform !== "linux") throw new Error("The local Chrome launcher currently supports Linux.");
if (command?.startsWith("chrome-extension://")) {
  let result;
  try { result = proof(command); }
  catch (error) { result = { error: error.code === "EEXIST" ? "This profile has already been used for pairing. Launch a fresh profile." : "Could not verify an unused Ponderosa Chrome profile." }; }
  const message = Buffer.from(JSON.stringify(result));
  const header = Buffer.alloc(4);
  header.writeUInt32LE(message.length);
  process.stdout.write(Buffer.concat([header, message]));
} else if (command === "setup") {
  setup(value);
} else if (command === "launch") {
  await launch();
} else if (command === "public-key") {
  console.log(createPublicKey(readFileSync(keyFile)).export({ format: "der", type: "spki" }).toString("base64url"));
} else {
  throw new Error("Use setup <extension-id>, public-key, or launch.");
}
