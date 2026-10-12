// The end-to-end tests run git and the built CLI; give them time on a busy machine.
import { defineConfig } from "vitest/config";

export default defineConfig({ test: { testTimeout: 30_000, hookTimeout: 60_000 } });
