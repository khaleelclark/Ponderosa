import { execFileSync, spawn } from "node:child_process";
import { createHash, createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, readSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

const name = "org.ponderosa.local_browser";
const resources = path.dirname(process.argv[1]);
const development = existsSync(path.join(resources, "development"));
const root = path.join(homedir(), "Library/Application Support", development ? "Ponderosa Local Browser Development" : "Ponderosa Local Browser");
const profile = path.join(root, "Chrome");
const launchFile = path.join(root, "chrome-process.json");
const pendingFile = path.join(root, "pending.json");
const ownerFile = path.join(root, "chat-owner.json");
const keyFile = path.join(root, "signing-key.pem");
const chrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const extensionId = readFileSync(path.join(resources, "extension-id"), "utf8").trim();
const bundledOrigin = readFileSync(path.join(resources, "engine-origin"), "utf8").trim();
const originFile = path.join(root, "engine-origin");
const engineOrigin = development && bundledOrigin === "https://preview.invalid"
  ? (existsSync(originFile) ? readFileSync(originFile, "utf8").trim() : "")
  : bundledOrigin;
const extension = `chrome-extension://${extensionId}/`;
const manifest = path.join(profile, "NativeMessagingHosts", name + ".json");

function privateDirectory(directory) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const info = lstatSync(directory);
  if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077)) {
    throw new Error("The helper's Chrome directory must belong to your macOS account.");
  }
}

function processStart(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) throw new Error("Invalid Chrome process.");
  return execFileSync("/bin/ps", ["-ww", "-o", "lstart=", "-p", String(pid)], { encoding: "utf8" }).trim();
}

function ownsProfile(pid) {
  try {
    const started = processStart(pid);
    const receipt = JSON.parse(readFileSync(launchFile, "utf8"));
    const binary = execFileSync("/bin/ps", ["-ww", "-o", "comm=", "-p", String(pid)], { encoding: "utf8" }).trim();
    const lock = readlinkSync(path.join(profile, "SingletonLock"));
    return Boolean(started && receipt.pid === pid && receipt.started === started && binary === chrome && lock.endsWith(`-${pid}`));
  } catch { return false; }
}

function configure() {
  if (process.platform !== "darwin" || !/^[a-p]{32}$/.test(extensionId)) throw new Error("Invalid macOS helper package.");
  privateDirectory(root);
  privateDirectory(profile);
  privateDirectory(path.dirname(manifest));
  if (!existsSync(keyFile)) {
    const { privateKey } = generateKeyPairSync("ed25519");
    writeFileSync(keyFile, privateKey.export({ format: "pem", type: "pkcs8" }), { flag: "wx", mode: 0o600 });
  }
  writeFileSync(manifest, JSON.stringify({
    name, description: "Ponderosa isolated Chrome", path: path.join(resources, "native-host"),
    type: "stdio", allowed_origins: [extension],
  }), { mode: 0o600 });
}

async function openChrome(url, incognito) {
  if (!existsSync(chrome)) throw new Error("Install Google Chrome in Applications, then try again.");
  const lock = path.join(profile, "SingletonLock");
  let existing;
  try { existing = Number(readlinkSync(lock).split("-").at(-1)); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  if (existing && !ownsProfile(existing)) {
    // Chrome may leave a singleton symlink after a crash. Chrome owns its reconciliation.
    let live = false;
    try { live = Boolean(processStart(existing)); } catch (error) { if (error.status !== 1) throw error; }
    if (live) throw new Error("Close the unrecognized Chrome instance using this profile before continuing.");
  }
  const args = [`--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check"];
  if (incognito) args.push("--incognito");
  const child = spawn(chrome, [...args, url], { detached: true, stdio: "ignore" });
  await new Promise((resolve, reject) => { child.once("error", reject); child.once("spawn", resolve); });
  if (!existing || !ownsProfile(existing)) {
    const started = processStart(child.pid);
    if (!started) throw new Error("Could not verify the Chrome launch.");
    writeFileSync(launchFile, JSON.stringify({ pid: child.pid, started }), { mode: 0o600 });
  }
  child.unref();
}

function pending() {
  const ticket = JSON.parse(readFileSync(pendingFile, "utf8"));
  if (ticket.origin !== engineOrigin || !(Date.parse(ticket.expiresAt) > Date.now())) throw new Error("The pairing expired. Choose Open Locally again.");
  return ticket;
}

async function launch(raw) {
  if (typeof raw !== "string" || raw.length > 1600) throw new Error("Invalid Ponderosa launch link.");
  const url = new URL(raw);
  const value = key => url.searchParams.get(key);
  const ticket = { origin: value("origin"), chat: value("chat"), code: value("code"), expiresAt: value("expiresAt") };
  if (url.protocol !== "ponderosa-local:" || url.host !== "pair" || url.pathname || url.hash || url.username || url.password ||
      ticket.origin !== engineOrigin ||
      !/^[A-Za-z0-9:_-]{1,160}$/.test(ticket.chat ?? "") || !/^[A-Za-z0-9_-]{32}$/.test(ticket.code ?? "") ||
      !(Date.parse(ticket.expiresAt) > Date.now() && Date.parse(ticket.expiresAt) < Date.now() + 6 * 60_000)) {
    throw new Error("Open Locally requires a fresh Ponderosa pairing.");
  }
  const owner = JSON.stringify([ticket.origin, ticket.chat]);
  if (existsSync(ownerFile) && readFileSync(ownerFile, "utf8") !== owner) {
    throw new Error("This preview profile is already assigned to another Chat.");
  }
  const temporary = pendingFile + "." + process.pid;
  writeFileSync(temporary, JSON.stringify(ticket), { flag: "wx", mode: 0o600 });
  renameSync(temporary, pendingFile);
  await openChrome(extension + "pair.html", true);
}

function readExactly(size) {
  const bytes = Buffer.alloc(size);
  for (let offset = 0; offset < size;) {
    const count = readSync(0, bytes, offset, size - offset);
    if (!count) throw new Error("Incomplete Chrome message.");
    offset += count;
  }
  return bytes;
}

function nativeMessage(caller) {
  if (caller !== extension || !ownsProfile(process.ppid)) throw new Error("Open Chrome through the Ponderosa helper.");
  const length = readExactly(4).readUInt32LE();
  if (length < 2 || length > 2048) throw new Error("Invalid Chrome message.");
  const message = JSON.parse(readExactly(length).toString("utf8"));
  const ticket = pending();
  const id = createHash("sha256").update(ticket.code).digest("base64url");
  if (message.action === "describe") return { origin: ticket.origin, id };
  if (message.action !== "claim" || message.id !== id) throw new Error("The pairing changed. Open Locally again.");
  const claimed = pendingFile + ".claimed-" + process.pid;
  renameSync(pendingFile, claimed);
  try {
    const exact = JSON.parse(readFileSync(claimed, "utf8"));
    if (exact.code !== ticket.code) throw new Error("The pairing changed. Open Locally again.");
    const owner = JSON.stringify([ticket.origin, ticket.chat]);
    // Cross-Chat reuse is disabled until desktop isolation and teardown are qualified.
    try { writeFileSync(ownerFile, owner, { flag: "wx", mode: 0o600 }); }
    catch (error) {
      if (error.code !== "EEXIST" || readFileSync(ownerFile, "utf8") !== owner) throw error;
    }
    const packet = JSON.stringify(["ponderosa-local-browser-desktop-v1", ticket.origin, ticket.chat, ticket.code]);
    return { origin: ticket.origin, chat: ticket.chat, code: ticket.code,
      proof: sign(null, Buffer.from(packet), readFileSync(keyFile)).toString("base64url") };
  } finally { rmSync(claimed, { force: true }); }
}

const [command, argument] = process.argv.slice(2);
if (command?.startsWith("chrome-extension://")) {
  let result;
  try { result = nativeMessage(command); }
  catch { result = { error: "The helper could not verify this private profile or pairing. Open Locally again from its Chat." }; }
  const body = Buffer.from(JSON.stringify(result));
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length);
  process.stdout.write(Buffer.concat([header, body]));
} else if (command === "engine-origin") {
  console.log(engineOrigin);
} else if (command === "enroll-origin") {
  if (!development || engineOrigin || !argument?.startsWith("https://") || new URL(argument).origin !== argument) {
    throw new Error("Enter the exact HTTPS origin of your Ponderosa test Engine.");
  }
  privateDirectory(root);
  writeFileSync(originFile, argument + "\n", { flag: "wx", mode: 0o600 });
} else {
  if (!engineOrigin) throw new Error("Open Ponderosa Local Browser.app to set up its test Engine address.");
  configure();
  if (command === "setup") {
    await openChrome(development ? "chrome://extensions/" : `https://chromewebstore.google.com/detail/${extensionId}`, false);
  } else if (command === "launch") {
    await launch(argument);
  } else if (command === "public-key") {
    console.log(createPublicKey(readFileSync(keyFile)).export({ format: "der", type: "spki" }).toString("base64url"));
  } else {
    throw new Error("Open Ponderosa Local Browser.app to set up this computer.");
  }
}
