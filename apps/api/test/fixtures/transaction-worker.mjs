// Test-only auxiliary Worker. The Workers Vitest pool starts this as a second
// isolate that shares the same local D1 database as the runner Worker, so a
// transaction race can cross a real Worker boundary without adding a
// production HTTP route. It accepts one repository call and returns only the
// status or the protocol code.
import { createAuthRateLimiter } from "../../rate-limits/limiter.mjs";
import { createE2eeTransactionRepository } from "../../repositories/e2ee-transactions.mjs";

export default {
  async fetch(request, env) {
    let body;
    try {
      body = await request.json();
    } catch {
      return Response.json({ ok: false, code: "malformed_request" });
    }
    const now = body.now;
    if (!Number.isSafeInteger(now) || typeof body.operation !== "string")
      return Response.json({ ok: false, code: "malformed_request" });
    const limiter = await createAuthRateLimiter({
      db: env.DB,
      request,
      key: new Uint8Array(32).fill(0x61),
      now: () => now,
    });
    const repository = createE2eeTransactionRepository(env.DB, {
      now: () => now,
      rateLimit: limiter.enforce,
    });
    try {
      const result = await repository[body.operation](body.args);
      return Response.json({
        ok: true,
        status: typeof result?.status === "string" ? result.status : null,
      });
    } catch (error) {
      return Response.json({
        ok: false,
        code: typeof error?.code === "string" ? error.code : "none",
      });
    }
  },
};
