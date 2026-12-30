import * as core from "@actions/core";
import { select } from "./action.ts";
import { parseInputs, ConfigurationError } from "./config.ts";
import { publish } from "./output.ts";

async function main() {
  const key = core.getInput("api-key");
  if (key) core.setSecret(key);
  const config = parseInputs(core.getInput);
  const { dir, decision } = await select(config, key);
  await publish(config, dir, decision);
}
main().catch((error) =>
  core.setFailed(
    error instanceof ConfigurationError
      ? error.message
      : "Unable to publish a safe selection. Check the workspace, runner temp and GitHub command files. Run the full suite.",
  ),
);
