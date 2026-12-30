import { test } from "vitest";
import { register } from "../register.js";

const routeTest = test.extend({ slug: "cart" });
routeTest("extended", ({ slug }) => {
  if (slug !== "cart") throw new Error("Missing fixture");
});
register();
