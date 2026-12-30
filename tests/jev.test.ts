import assert from "node:assert/strict";
import { test } from "node:test";
import { score, type Runtime } from "../src/providers/jev.ts";
import { ScoringError, type ScoreInput } from "../src/providers/types.ts";

function input(count = 1): ScoreInput {
  return {
    model: "jev-1.16.0",
    key: "offline-credential",
    metrics: { requests: 0, elapsedMs: 0 },
    change: {
      code: "production-diff",
      paths: ["Sources/Session.swift"],
      patch: "-let ttl = 3600\n+let ttl = 1800",
    },
    tests: Array.from({ length: count }, (_, i) => ({
      id: `opaque-${i}`,
      name: `Session/refresh${i}`,
      sourcePath: "Private.swift",
    })),
  };
}
function fake(fetch: Runtime["fetch"]) {
  let now = 0;
  return {
    fetch,
    now: () => now,
    random: () => 0,
    wait: async (ms: number) => {
      now += ms;
    },
  };
}
function success(init?: RequestInit) {
  const { model, questions } = JSON.parse(String(init?.body));
  return Response.json({
    model,
    answers: Object.fromEntries(
      Object.keys(questions).map((q) => [q, { type: "noul", noul: 0.3 }]),
    ),
    usage: { input_tokens: 100, output_tokens: 2 },
  });
}
test("every opaque ID in bounded batches, shared state and exact HTTPS contract", async () => {
  const data = input(620);
  const seen = new Set<string>();
  const result = await score(
    data,
    fake(async (url, init) => {
      assert.equal(url, "https://api.typesafe.ai/v1/systemone");
      assert.equal(init?.method, "POST");
      assert.equal(init?.redirect, "manual");
      assert.equal(new Headers(init?.headers).get("authorization"), `Bearer ${data.key}`);
      assert.ok(init?.signal);
      const text = String(init.body);
      assert.ok(Buffer.byteLength(text) < 56_000);
      assert.doesNotMatch(text, /offline-credential|opaque-|Private.swift/);
      const parsed = JSON.parse(text);
      assert.deepEqual(parsed.state, {
        changed_paths: data.change.paths,
        code_withheld: false,
        patch: data.change.patch,
      });
      for (const id of Object.keys(parsed.questions)) {
        assert.match(id, /^q\d{4}$/);
        assert.equal(parsed.questions[id].type, "noul");
        assert.match(parsed.questions[id].instructions.test_name, /Session\/refresh/);
        assert.ok(!seen.has(id));
        seen.add(id);
      }
      return success(init);
    }),
  );
  assert.ok(data.metrics.requests > 1);
  assert.equal(data.metrics.inputTokens, data.metrics.requests * 100);
  assert.equal(data.metrics.outputTokens, data.metrics.requests * 2);
  assert.equal(result.size, 620);
  assert.equal(result.get("opaque-619"), 0.3);
});
test("paths-only requests explicitly withhold code across every batch and retry", async () => {
  const data = input(500);
  data.change = { code: "paths-only", paths: data.change.paths };
  let requests = 0;
  await score(
    data,
    fake(async (_, init) => {
      const body = JSON.parse(String(init?.body));
      assert.deepEqual(body.state, { changed_paths: data.change.paths, code_withheld: true });
      assert.doesNotMatch(String(init?.body), /opaque-|Private.swift|let ttl/);
      for (const id of Object.keys(body.questions))
        assert.match(body.questions[id].instructions.question, /code_withheld/);
      if (++requests === 1) return new Response("", { status: 429 });
      return success(init);
    }),
  );
  assert.ok(requests > 2);
});
test("provider context overflow bisects without dropping candidates and stops at one", async () => {
  const data = input(4);
  const clock = fake(async (_, init) =>
    Object.keys(JSON.parse(String(init?.body)).questions).length > 1
      ? Response.json({ detail: { code: "max_tokens_exceeded" } }, { status: 400 })
      : success(init),
  );
  assert.equal((await score(data, clock)).size, 4);
  assert.equal(data.metrics.requests, 7);
  const huge = input();
  assert.equal(huge.change.code, "production-diff");
  huge.change.patch = "💡".repeat(7000);
  await assert.rejects(score(huge, clock), ScoringError);
  assert.equal(huge.metrics.requests, 0);
  await assert.rejects(
    score(
      input(),
      fake(async () => new Response("", { status: 413 })),
    ),
    ScoringError,
  );
});
test("reject mismatched model, type, question set and invalid or missing scores", async () => {
  const { model } = input();
  const good = { type: "noul", noul: 0.1 };
  for (const body of [
    { model: "other", answers: { q0001: good } },
    { model, answers: { q0002: good } },
    { model, answers: { q0001: good, q2: good } },
    { model, answers: {} },
    { model, answers: { q0001: { type: "score", noul: 0.1 } } },
    ...[-1, 1.1, null, "0.4", undefined].map((noul) => ({
      model,
      answers: { q0001: { type: "noul", noul } },
    })),
  ]) {
    const data = input();
    await assert.rejects(
      score(
        data,
        fake(async () => Response.json(body)),
      ),
    );
    assert.equal(data.metrics.requests, 1);
  }
  await assert.rejects(
    score(
      input(),
      fake(async () => new Response("invalid JSON")),
    ),
  );
  await assert.rejects(
    score(
      input(),
      fake(async () => new Response("x".repeat(300000))),
    ),
  );
});
test("respect Retry-After and backoff across 429 and 529", async () => {
  const data = input();
  const clock = fake(async (_, init) => {
    switch (data.metrics.requests) {
      case 1:
        return new Response(null, { status: 429, headers: { "retry-after": "2" } });
      case 2:
        return new Response(null, { status: 529 });
      default:
        return success(init);
    }
  });
  assert.equal((await score(data, clock)).size, 1);
  assert.deepEqual(data.metrics, {
    requests: 3,
    elapsedMs: 2500,
    inputTokens: 100,
    outputTokens: 2,
  });
});
test("no retries on invalid credentials or redirects, deadline and retry exhaustion", async () => {
  for (const status of [401, 403, 302, 422, 503, 0, 429]) {
    const data = input();
    await assert.rejects(
      score(
        data,
        fake(async () => {
          if (!status) throw new DOMException("timeout", "TimeoutError");
          return new Response(null, {
            status,
            headers: status === 429 ? { "retry-after": "46" } : {},
          });
        }),
      ),
    );
    assert.equal(data.metrics.requests, status === 0 || status === 503 ? 3 : 1);
  }
  const clock = fake(async (_, init) => {
    await clock.wait(46_000);
    return success(init);
  });
  await assert.rejects(score(input(), clock));
});
test("batch workers respect the concurrency bound and discard all partial scores on failure", async () => {
  let peak = 0,
    active = 0;
  const data = input(1200);
  const scores = await score(
    data,
    fake(async (_url, init) => {
      peak = Math.max(peak, ++active);
      await new Promise((resolve) => setImmediate(resolve));
      active--;
      return success(init);
    }),
  );
  assert.equal(peak, 2);
  assert.equal(scores.size, 1200);
  const broken = input(1200);
  await assert.rejects(
    score(
      broken,
      fake(async (_url, init) => {
        if (broken.metrics.requests === 1) return new Response("", { status: 401 });
        await new Promise((resolve) => setImmediate(resolve));
        return success(init);
      }),
    ),
    (e: unknown) => e instanceof ScoringError && e.kind === "authentication",
  );
  assert.equal(broken.metrics.requests, 2);
});
test("a broken response stream retries without accepting partial scores or retrying authentication", async () => {
  const dropped = (status: number) =>
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"answers":'));
        },
        pull(controller) {
          controller.error(new TypeError("disconnected"));
        },
      }),
      { status },
    );
  const data = input();
  const values = await score(
    data,
    fake(async (_, init) => (data.metrics.requests === 1 ? dropped(200) : success(init))),
  );
  assert.equal(values.get("opaque-0"), 0.3);
  assert.equal(data.metrics.requests, 2);
  assert.equal(data.metrics.elapsedMs, 250);
  for (const status of [200, 401]) {
    const failed = input();
    await assert.rejects(
      score(
        failed,
        fake(async () => dropped(status)),
      ),
      status === 401 ? /authentication/ : /transient/,
    );
    assert.equal(failed.metrics.requests, status === 401 ? 1 : 3);
  }
});
