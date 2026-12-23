import type { ChildProcess } from "node:child_process";
import { constants } from "node:os";

const categories = {
  chrome: {
    "sandbox-unavailable": /No usable sandbox|SUID sandbox helper binary|Failed to move to new namespace/i,
    "profile-socket-path-too-long": /Socket path too long/i,
    "x-connection-failed": /Missing X server or \$DISPLAY|cannot open display/i,
  },
  display: {
    "x-server-startup-failed": /Fatal server error|Server is already active/i,
  },
  vnc: {
    "x-connection-failed": /XOpenDisplay failed|unable to open display/i,
    "vnc-socket-failed": /bind.*(?:failed|address already in use)/i,
  },
  editor: {
    "sandbox-admission-failed": /No permissions to create (?:a new namespace|new namespace)|(?:creating|create) (?:a new |new )?namespace[^\n]{0,64}Operation not permitted|Permission denied.*namespace/i,
    "bubblewrap-error": /(^|\n)bwrap:/i,
    "sandbox-mount-failed": /bwrap: .*?(?:bind mount|mounting)/i,
    "sandbox-python-entered": /\bsandbox-python-entered\b/,
    "tk-imported": /\btk-imported\b/,
    "tk-import-failed": /(?:ModuleNotFoundError|ImportError):/i,
    "tk-connected": /\btk-connected\b/,
    "tk-x-connection-failed": /TclError: (?:couldn't connect to display|no display name)/i,
    "tk-startup-failed": /TclError:/i,
  },
  "x-command": {
    "x-connection-failed": /unable to open display|cannot open display|failed creating new xdo instance/i,
  },
};

function errorCode(value: unknown) {
  if (Number.isSafeInteger(value)) return value;
  if (typeof value === "string" && ["EACCES", "EINVAL", "EIO", "EMFILE", "ENFILE", "ENOENT", "ENOEXEC", "ENOMEM", "EPERM", "ETIMEDOUT", "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"].includes(value)) return value;
}

function signalName(value: unknown) {
  if (typeof value === "string" && Object.hasOwn(constants.signals, value)) return value;
}

let nextLaunch = 0;

export function desktopStartupDiagnostics(fixture: "native-browser" | "private-editor") {
  if (process.env.PONDEROSA_TEST_DESKTOP_STARTUP_DIAGNOSTICS !== "1") return;
  const started = Date.now();
  const launch = ++nextLaunch;
  const phase = (step: string, details: object = {}) => {
    console.error("desktop-startup", JSON.stringify({
      fixture, step, launch, pid: process.pid, uid: process.getuid?.(), elapsedMs: Date.now() - started, ...details,
    }));
  };
  let collecting = true;
  const finishChildren: Array<() => object> = [];
  return {
    phase,
    finish(step: "startup-complete" | "startup-failed", details: object = {}) {
      collecting = false;
      const children = finishChildren.splice(0).map(finish => finish());
      phase(step, { ...details, children });
    },
    observe(child: ChildProcess, role: Exclude<keyof typeof categories, "x-command">) {
      let overlap = "";
      const observed = new Set<string>();
      phase("spawn", { role, childPid: child.pid });
      child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
        if (!collecting) return;
        const text = overlap + chunk;
        for (const [category, pattern] of Object.entries(categories[role])) {
          if (pattern.test(text)) observed.add(category);
        }
        // Retain only enough overlap to recognize a split diagnostic phrase.
        overlap = text.slice(-160);
      });
      child.on("error", (error: NodeJS.ErrnoException) => phase("spawn-error", { role, code: errorCode(error.code) }));
      child.once("close", (code, signal) => phase("process-close", { role, childPid: child.pid, code, signal }));
      finishChildren.push(() => {
        overlap = "";
        return { role, childPid: child.pid, exitCode: child.exitCode, signal: child.signalCode, categories: [...observed] };
      });
    },
    commandError(error: unknown) {
      const failure = error as { code?: unknown; signal?: unknown; killed?: unknown; stderr?: unknown };
      return {
        code: errorCode(failure.code),
        signal: signalName(failure.signal),
        killed: failure.killed === true,
        categories: Object.entries(categories["x-command"]).filter(([, pattern]) =>
          typeof failure.stderr === "string" && pattern.test(failure.stderr)).map(([category]) => category),
      };
    },
  };
}
