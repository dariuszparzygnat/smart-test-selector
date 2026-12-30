import { test } from "e2e";
test.setup("sign in", { sessions: ["admin"] }, async ({ session }) => {
  await session.save("admin");
});
test("checkout", { session: "admin" }, async () => {});
test.describe("sequence", { serial: true }, () => {
  test("start", async () => {});
  test("middle", async () => {});
  test("finish", async () => {});
});
