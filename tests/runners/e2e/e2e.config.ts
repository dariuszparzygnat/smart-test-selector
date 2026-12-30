import { defineEngine, ENGINE_SPI_VERSION } from "e2e/engine";

// Allow session setup and restore without a browser or external services.
const engine = defineEngine({
  name: "fixture",
  version: "1.0.0",
  spiVersion: ENGINE_SPI_VERSION,
  platform: "custom",
  state: {
    async capture() {
      return { format: "fixture", version: 1, data: {} };
    },
    async restore() {},
  },
});

export default {
  targets: [
    { name: "first", engine },
    { name: "second", engine },
  ],
};
