import { test } from "@playwright/test";
test("adds > 0", async () => {});
test("removes", async () => {});
test.skip("skipped", async () => {});
test.fixme("unfinished", async () => {});
test.describe
  .serial("order", () => {
    let ready = false;
    test("setup", () => {
      ready = true;
    });
    test.describe("nested", () => {
      test("use cart", () => {
        if (!ready) throw new Error("missing the preceding step");
      });
    });
  });
