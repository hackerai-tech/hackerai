import { defineConfig } from "@playwright/test";
import base, { browserProject } from "./playwright.config";

export default defineConfig(base, {
  projects: [
    browserProject("firefox", "Desktop Firefox"),
    browserProject("webkit", "Desktop Safari"),
    browserProject("Mobile Chrome", "Pixel 7"),
    browserProject("Mobile Safari", "iPhone 13"),
  ],
});
