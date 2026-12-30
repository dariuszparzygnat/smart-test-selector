import { test } from "e2e";
test.setup("sign in", { sessions: ["admin"] }, async ({ session }) => {
  await session.save("admin");
});
