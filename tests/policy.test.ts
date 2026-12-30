import assert from "node:assert/strict";
import { test } from "node:test";
import { matchAlways, propose, required } from "../src/policy.ts";
import { normalize } from "../src/discovery.ts";
const tests = normalize('["D","C","B","A"]');
test("mandatory globs include dot-prefixed titles and hidden path components", () => {
  const items = normalize('[".smoke","tests/.hidden/case",".folder/test.py::test_a","other"]');
  assert.deepEqual(
    [...matchAlways(items, ["*smoke", "tests/**", "**/test.py::*"]).ids],
    [".smoke", "tests/.hidden/case", ".folder/test.py::test_a"],
  );
});
const rules = { min: 2, threshold: 0.6, always: ["C"] };
const must = required(tests, new Set(), rules);
const pick = (...scores: number[]) =>
  propose(tests, must, new Map(scores.map((s, i) => [String.fromCharCode(i + 65), s])), rules);
test("threshold union, top-k and mandatory acceptance case", () => {
  assert.deepEqual(pick(0.91, 0.57, 0.08, 0.02), {
    ids: ["A", "B", "C"],
    reasons: { A: ["above-threshold", "top-k"], B: ["top-k"], C: ["mandatory"] },
  });
  assert.deepEqual(pick(0.91, 0.65, 0.08, 0.6)?.ids, ["A", "B", "D", "C"]);
  assert.deepEqual(pick(0.91, 0.57, 0.08, 0.57)?.ids, ["A", "B", "C"]);
  assert.deepEqual(pick(0.5, 0.1, 0.4, 0.1)?.ids, ["A", "C"]);
  for (const scores of [
    [0, 0, 0, 0],
    [1, 1],
    [0.2, 0.3, 1, NaN],
    [0, 0, 0, 1.1],
  ])
    assert.equal(pick(...scores), undefined);
});
test("case-sensitive globs and changed tests cannot be dropped, UTF-16 ties", () => {
  const tests = normalize('["Tests/Smoke/Z","Tests/Smoke/ä","tests/Smoke/C","__proto__","Other"]');
  const rules = { min: 1, threshold: 0.8, always: ["Tests/Smoke/**"] };
  const must = required(tests, new Set(["__proto__", "Tests/Smoke/Z"]), rules);
  const scores = new Map(tests.map((t) => [t.id, 0.2]));
  const result = propose(tests, must, scores, rules);
  assert.deepEqual(result?.ids, ["Other", "Tests/Smoke/Z", "Tests/Smoke/ä", "__proto__"]);
  assert.deepEqual(result?.reasons["Tests/Smoke/Z"], ["changed-test", "mandatory"]);
  assert.deepEqual(result, propose([...tests].reverse(), must, scores, rules));
});
test("literal bracketed IDs take precedence over glob character classes", () => {
  const tests = normalize(
    JSON.stringify(["test.py::test[abc]", "test.py::testa", "[webkit] › checkout", "other"]),
  );
  const matches = required(tests, new Set(), {
    ...rules,
    always: ["test.py::test[abc]", "[webkit] › checkout"],
  });
  assert.deepEqual([...matches.keys()], ["[webkit] › checkout", "test.py::test[abc]"]);
});
test("Swift always-include globs keep literal parameter lists after wildcards", () => {
  const tests = normalize(
    '["App/Cart/testAdd()","App/Cart/testItem(_:)","App/Cart/other()","App/Other/testAdd()","App/Cart/test"]',
  );
  const matched = required(tests, new Set(), {
    ...rules,
    always: ["App/Cart/test*()", "App/Cart/test*(_:)"],
  });
  assert.deepEqual([...matched.keys()], ["App/Cart/testAdd()", "App/Cart/testItem(_:)"]);
});
test("mandatory globs preserve bracketed route names and PHP namespace separators", () => {
  const cases = [
    ["app/[slug]/**", "app/[slug]/opens"],
    ["app/[[...slug]]/*.[jt]s", "app/[[...slug]]/cart.ts"],
    ["app/[id].[jt]s", "app/[id].js"],
    [String.raw`App\Tests\*`, String.raw`App\Tests\Login::check`],
  ] as const;
  for (const [pattern, id] of cases) {
    const tests = normalize(JSON.stringify([id, "App/Tests/other", "app/s/opens"]));
    assert.deepEqual([...matchAlways(tests, [pattern], "custom").ids], [id]);
  }
  const plain = normalize(JSON.stringify(["app/s/opens", "app/x/opens"]));
  assert.deepEqual([...matchAlways(plain, ["app/[st]/**"]).ids], ["app/s/opens"]);
});
test("Playwright project globs span zero or more directories without crossing projects", () => {
  const web = [
    "[web] › cart.spec.ts › opens",
    "[web] › nested/cart.spec.ts › opens",
    "[web] › nested/deep/cart.spec.ts › loads /api/items",
  ];
  const other = "[mobile] › nested/cart.spec.ts › opens";
  const items = normalize(JSON.stringify([...web, other, "w › cart.spec.ts › opens"]));
  for (const kind of ["playwright", "custom"] as const) {
    assert.deepEqual(matchAlways(items, ["**/cart.spec.ts › *"], kind), {
      ids: new Set([...web, other]),
      unmatched: [],
    });
    for (const pattern of ["[web] › **", "[web] › **/cart.spec.ts › *"]) {
      assert.deepEqual(matchAlways(items, [pattern], kind), { ids: new Set(web), unmatched: [] });
    }
    assert.deepEqual(matchAlways(items, ["[web] › *"], kind).ids, new Set([web[0]]));
    assert.deepEqual(matchAlways(items, ["[*] › **"], kind).ids, new Set([...web, other]));
    assert.deepEqual(matchAlways(items, ["[absent] › **"], kind).unmatched, [1]);
  }
});
test("literal routes retain slash-containing titles even when a sibling matches the raw rule", () => {
  for (const prefix of ["", "[web] › "]) {
    const path = `${prefix}app/[slug]/cart.spec.ts › `;
    const titles = [`${path}simple`, `${path}loads /api/items`];
    const items = normalize(
      JSON.stringify([
        ...titles,
        `${prefix}app/[slug]/deep/cart.spec.ts › another`,
        `${prefix}app/s/cart.spec.ts › simple`,
        `${prefix}app/s/cart.spec.ts › loads /api/items`,
      ]),
    );
    for (const kind of ["playwright", "custom"] as const) {
      assert.deepEqual(matchAlways(items, [`${prefix}app/[slug]/*`], kind).ids, new Set(titles));
      assert.deepEqual(matchAlways(items, [`${path}*`], kind), {
        ids: new Set(titles),
        unmatched: [],
      });
      assert.deepEqual(matchAlways(items, [`${path}loads /api/*`], kind).ids, new Set([titles[1]]));
    }
  }
});
test("literal route segments in a title survive normalization and low scores", () => {
  for (const prefix of ["", "[web] › "]) {
    const path = `${prefix}app/[slug]/cart.spec.ts › loads /api/`;
    const literal = `${path}[id]/a/b`;
    const incidental = `${path}i/a`;
    const items = normalize(JSON.stringify([literal, incidental, "baseline"]));
    const rules = { min: 1, threshold: 0.8, always: [`${path}[id]/*`] };
    const scores = new Map(items.map(({ id }) => [id, id === "baseline" ? 1 : 0]));
    for (const kind of ["playwright", "custom"] as const) {
      const { ids, unmatched } = matchAlways(items, rules.always, kind);
      assert.deepEqual(unmatched, []);
      const result = propose(items, required(items, new Set(), rules, ids), scores, rules);
      assert.deepEqual(result?.ids, ["baseline", literal]);
      assert.deepEqual(result?.reasons[literal], ["mandatory"]);
    }
  }
});
test("literal title tags remain mandatory alongside character-class matches on the same route", () => {
  for (const prefix of ["", "[web] › "]) {
    const route = `${prefix}app/[slug]/cart.spec.ts › `;
    const tagged = `${route}pays [smoke]`;
    const sibling = `${route}loads /api/home`;
    const items = normalize(
      JSON.stringify([tagged, sibling, `${prefix}app/s/cart.spec.ts › pays [smoke]`, "baseline"]),
    );
    const scores = new Map(items.map(({ id }) => [id, id === "baseline" ? 1 : 0]));
    for (const kind of ["playwright", "custom"] as const) {
      for (const ext of ["ts", "[jt]s"]) {
        const always = [`${prefix}app/[slug]/cart.spec.${ext} › *[smoke]`];
        const { ids, unmatched } = matchAlways(items, always, kind);
        assert.deepEqual(unmatched, []);
        const rules = { min: 1, threshold: 0.8, always };
        const result = propose(items, required(items, new Set(), rules, ids), scores, rules);
        assert.deepEqual(new Set(result?.ids), new Set(["baseline", tagged, sibling]));
        assert.deepEqual(result?.reasons[tagged], ["mandatory"]);
      }
    }
  }
});
test("selecting a mandatory serial step includes its prerequisite with the original ID", () => {
  const items = normalize(
    JSON.stringify([
      { id: "setup", group: "serial" },
      { id: "verify", group: "serial" },
      "unrelated",
      "baseline",
    ]),
  );
  const rules = { min: 1, threshold: 0.8, always: ["verify"] };
  const chosen = propose(
    items,
    required(items, new Set(), rules),
    new Map(items.map((t) => [t.id, t.id === "baseline" ? 0.9 : 0.1])),
    rules,
  );
  assert.deepEqual(chosen?.ids, ["baseline", "verify", "setup"]);
  assert.deepEqual(chosen?.reasons.setup, ["run-together"]);
});
test("always-include covers slash-containing parameter values and test titles", () => {
  const titles = normalize('["fetch/cart/1","fetch/other"]');
  assert.deepEqual(
    [...matchAlways(titles, ["fetch/*"], "jest").ids],
    ["fetch/cart/1", "fetch/other"],
  );
  assert.deepEqual([...matchAlways(titles, ["fetch/*"], "jest-files").ids], ["fetch/other"]);
  const cases = [
    ["tests/test_api.py::test_path*", "tests/test_api.py::test_path[/a/b]"],
    ["tests/test_api.py::test_path[*]", "tests/test_api.py::test_path[/a/b]"],
    ["**/cart.spec.js › *", "[web] › tests/cart.spec.js › loads /cart"],
    ["fetch*", "fetch/cart"],
    ["**/test_api.py::test_*", "tests/sub/test_api.py::test_path[with/slash]"],
    ["[web] › flow.spec.js › *", "[web] › flow.spec.js › loads /api/cart"],
    ["* › loads *", "flow.spec.js › loads /api/cart"],
    ["fetches *", "fetches /items/list"],
    ["Example.Cart.*", "Example.Cart.Get(/api/cart)"],
  ] as const;
  for (const [pattern, id] of cases) {
    const matches = required(normalize(JSON.stringify([id, "different"])), new Set(), {
      ...rules,
      always: [pattern],
    });
    assert.deepEqual([...matches.keys()], [id], pattern);
  }
});
