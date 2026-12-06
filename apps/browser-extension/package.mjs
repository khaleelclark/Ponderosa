import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { writeDependencyNotices } from "../../packaging/third-party-notices.mjs";
import { fileURLToPath } from "node:url";
await mkdir(new URL("./dist/", import.meta.url), { recursive: true });
for (const file of ["manifest.json", "icon-128.png", "popup.html", "pair.html", "popup.css", "README.md", "local-browser-host.mjs"]) await copyFile(new URL(file, import.meta.url), new URL(`dist/${file}`, import.meta.url));
const worker = new URL("./dist/worker.js", import.meta.url);
await copyFile(new URL("../../packages/core/dist/browser-network.js", import.meta.url), new URL("./dist/browser-network.js", import.meta.url));
await writeFile(worker, (await readFile(worker, "utf8")).replace('from "@ponderosa/core/browser-network"', 'from "./browser-network.js"'));
writeDependencyNotices([fileURLToPath(new URL("./package.json", import.meta.url))],
  fileURLToPath(new URL("./dist/notices", import.meta.url)));
