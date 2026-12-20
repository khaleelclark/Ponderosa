const HOST_ONLY_ENVIRONMENT_KEYS = [
  "PONDEROSA_LAUNCHER_CONTROL_TOKEN",
  "PONDEROSA_AUTH_TOKEN",
  "PONDEROSA_JOB_RADAR_APPROVAL_TOKEN",
  "PONDEROSA_VAPID_PRIVATE_KEY",
  "NODE_ENV",
  "PONDEROSA_DATA_DIR",
  "PONDEROSA_REPORTED_DATA_DIR",
  "PONDEROSA_LAUNCHER_DATA_DIR",
  "PONDEROSA_LAUNCHER_GENERATION",
  "PONDEROSA_INSTALL_ROOT",
  "PONDEROSA_STATE_TRANSFER",
  "PONDEROSA_HOST",
  "PONDEROSA_PORT",
  "PONDEROSA_BROWSER_SERVICE_SOCKET",
  "PONDEROSA_START_DRAINED",
  "PONDEROSA_BRANCH_ADMISSION_HOLD",
  "PONDEROSA_SHUTDOWN_RECOVERY",
  "PONDEROSA_SHUTDOWN_RECOVERY_PID",
  "PONDEROSA_SHUTDOWN_RECOVERY_REQUESTED_AT",
  "PONDEROSA_SHUTDOWN_RECOVERY_BIRTH_MARKER",
  "PONDEROSA_AGENT_SCOPE_MODE",
  "PONDEROSA_AGENT_PARENT_UNIT",
  "PONDEROSA_AGENT_WORKLOAD_SLICE",
  "PONDEROSA_AGENT_MEMORY_MAX_MIB",
] as const;

/**
 * Provider CLIs and their tool descendants must not inherit launcher or other
 * host-only credentials. Keep this boundary in the shared engine layer so a
 * new adapter cannot accidentally clone the complete server environment.
 */
export function runtimeEnvironment(
  overrides?: Readonly<Record<string, string | undefined>>,
): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = { ...process.env, ...overrides };
  for (const key of HOST_ONLY_ENVIRONMENT_KEYS) delete environment[key];
  return environment;
}

/** Snapshot existing native environment without selecting a different credential
 * on the user's behalf. The returned object is process-local and never persisted. */
export function claudeBillingEnvironment(
  overrides: Readonly<Record<string, string | undefined>> | undefined,
  expected?: "subscription" | "api",
): Record<string, string> {
  const environment = runtimeEnvironment(overrides);
  const snapshot = () => Object.fromEntries(Object.entries(environment).filter((entry): entry is [string, string] => entry[1] !== undefined));
  if (!expected) return snapshot();
  const key = Boolean(environment.ANTHROPIC_API_KEY?.trim());
  const conflicting = [environment.ANTHROPIC_AUTH_TOKEN, environment.CLAUDE_CODE_OAUTH_TOKEN]
    .some(value => Boolean(value?.trim()));
  if ((expected === "api" && (!key || conflicting)) || (expected === "subscription" && (key || Boolean(environment.ANTHROPIC_AUTH_TOKEN?.trim())))) {
    throw new Error("Claude native credential selectors differ from the human billing-mode selection; no provider input sent");
  }
  return snapshot();
}

/** Named provider credentials already inherited by the native CLI; retain only within the caller's Run. */
export function inheritedProviderCredentialValues(environment: NodeJS.ProcessEnv = process.env): Array<string | undefined> {
  return [environment.ANTHROPIC_API_KEY, environment.ANTHROPIC_AUTH_TOKEN, environment.CLAUDE_CODE_OAUTH_TOKEN,
    environment.OPENAI_API_KEY, environment.CODEX_API_KEY, environment.GEMINI_API_KEY, environment.GOOGLE_API_KEY];
}

/** Preserve native Google account selection without passing another engine's keys or Run bearer. */
export function antigravityRuntimeEnvironment(overrides?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const environment = runtimeEnvironment(overrides);
  for (const key of Object.keys(environment)) {
    if (/^PONDEROSA_AGENT_/iu.test(key) ||
        /^(?:OPENAI_API_KEY|CODEX_API_KEY|ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN|CLAUDE_CODE_OAUTH_TOKEN)$/iu.test(key)) {
      // JsonRpcProcess merges overrides over the parent environment again.
      environment[key] = undefined;
    }
  }
  return environment;
}

/** Headless uses the enrolled native profile for both catalog and execution. */
export function antigravityHeadlessEnvironment(overrides?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = antigravityRuntimeEnvironment(overrides);
  if (Object.entries(env).some(([key, value]) => value &&
      /^(?:GOOGLE_API_KEY|GEMINI_API_KEY|GOOGLE_APPLICATION_CREDENTIALS|AGY_ADC_AUTH|AGY_HOME|GEMINI_CLI_HOME)$/iu.test(key))) {
    throw new Error("Antigravity headless requires native sign-in with the default profile");
  }
  return env;
}
