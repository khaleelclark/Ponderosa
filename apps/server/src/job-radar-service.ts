export function jobRadarService(path: string, fixture = false) {
  const origin = fixture ? process.env.PONDEROSA_GUARDED_FIXTURE_APPROVAL_ORIGIN : process.env.PONDEROSA_JOB_RADAR_APPROVAL_ORIGIN;
  const token = fixture ? process.env.PONDEROSA_GUARDED_FIXTURE_APPROVAL_TOKEN : process.env.PONDEROSA_JOB_RADAR_APPROVAL_TOKEN;
  if (!origin || !token) return;
  try {
    const url = new URL(origin);
    if (url.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(url.hostname) &&
        url.port && !url.username && !url.password && url.pathname === "/" && !url.search && !url.hash) {
      return { url: new URL(path, url), token };
    }
  } catch {
    return;
  }
}

export async function readJobRadarResponse(response: Response): Promise<Record<string, unknown> | undefined> {
  if (!response.body) return;
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > 64 * 1024) return;
    chunks.push(Buffer.from(chunk));
  }
  const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
}

export function jobRadarOperatorOrigin() {
  const origin = URL.parse(process.env.PONDEROSA_JOB_RADAR_OPERATOR_ORIGIN ?? '');
  if (!origin || origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash ||
      (origin.protocol !== 'https:' && !(origin.protocol === 'http:' && ['127.0.0.1','[::1]'].includes(origin.hostname)))) return;
  return origin;
}
