import { defineConfig, devices } from "@playwright/test";

export default defineConfig({
  testDir: "tests/browser",
  projects: [{ name: "Mobile Chromium", use: { ...devices["Pixel 7"] } }],
});
