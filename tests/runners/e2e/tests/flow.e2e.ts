import { test } from "e2e";
import "../sessions.ts";
test("checkout", { session: "admin" }, async () => {});
test.describe("sequence", { serial: true }, () => {
  test("start", async () => {});
  test("middle", async () => {});
  test("finish", async () => {});
});
