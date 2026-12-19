import { defineConfig, mergeConfig } from "vitest/config";
import fleet from "./vitest.fleet.mjs";

export default mergeConfig(fleet, defineConfig({
  test: { provide: { weeklyFleetReplay: true } },
}));
