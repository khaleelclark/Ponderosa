import { randomUUID } from "node:crypto";
import { request as fixtureHttpRequest } from "node:http";
import { guardedFixtureOrigin, type GuardedFixtureDispatch, type GuardedFixtureResult } from "./guarded-browser-fixture.js";

export function sendGuardedFixtureOnce(
  input: GuardedFixtureDispatch,
  body: Buffer,
  contentType: string,
  signal: AbortSignal = AbortSignal.timeout(8000),
): Promise<GuardedFixtureResult> {
  // No pooled connection, redirect handling, or HTTP-client POST retry.
  const origin = guardedFixtureOrigin(process.env.PONDEROSA_GUARDED_FIXTURE_ORIGIN);
  if (!origin || input.destination !== `${origin}/postings/${input.postingId}/submit` || signal.aborted) {
    return Promise.resolve({status: "blocked"});
  }
  return new Promise(resolve => {
    const request = fixtureHttpRequest(input.destination, {
      method: "POST", agent: false, signal,
      headers: { "content-type": contentType, "content-length": body.length },
    }, response => {
      const headers = response.headers;
      const receipt = headers["x-ponderosa-fixture-receipt"];
      response.once("error", () => resolve({ status: "uncertain" }));
      response.once("aborted", () => resolve({ status: "uncertain" }));
      let bytes = 0;
      response.on("data", (chunk: Buffer) => {
        if ((bytes += chunk.length) > 4096) response.destroy();
      });
      response.once("end", () => {
        if (!response.complete || response.statusCode !== 201 ||
            headers["x-ponderosa-fixture-observation"] !== "application-created-v1" ||
            headers["x-ponderosa-fixture-posting"] !== input.postingId ||
            headers["x-ponderosa-fixture-attempt"] !== input.attemptId ||
            headers["x-ponderosa-fixture-packet"] !== input.packetSha256 ||
            typeof receipt !== "string" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(receipt)) {
          resolve({ status: "uncertain" });
        } else {
          resolve({ status: "observed", evidenceId: randomUUID(), fixtureReceiptId: receipt,
            attemptId: input.attemptId, packetSha256: input.packetSha256, postingId: input.postingId });
        }
      });
    });
    request.once("error", () => resolve({ status: "uncertain" }));
    request.end(body);
  });
}
