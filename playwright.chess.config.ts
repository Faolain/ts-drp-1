import { defineConfig } from "@playwright/test";

import chat from "./playwright.track-w2-chat-membership.config";

export default defineConfig({ ...chat, testMatch: /chess\.pw\.ts$/u, timeout: 240_000, expect: { timeout: 60_000 } });
