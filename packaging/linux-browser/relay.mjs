import { createInterface } from "node:readline";
import { startLinuxBrowserRelay } from "./linux-browser-relay.mjs";

const input = createInterface({ input: process.stdin, terminal: false });
const lifetime = new AbortController();
input.once("close", () => lifetime.abort());
const [line] = await new Promise((resolve, reject) => {
  input.once("line", value => resolve([value]));
  input.once("close", () => reject(new Error("Browser relay configuration missing")));
});
await startLinuxBrowserRelay({
  ...JSON.parse(line),
  socketPath: process.argv[2],
  assertCurrent: () => lifetime.signal.throwIfAborted(),
  signal: lifetime.signal,
});
process.stdout.write('{"ready":true}\n');
