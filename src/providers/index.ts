import { chatgptProvider } from "./chatgpt.ts";
import { claudeProvider } from "./claude.ts";
import { commandcodeProvider } from "./commandcode.ts";
import type { Provider } from "./provider.ts";

// TODO(antigravity): Google OAuth login + quota endpoint, as a fourth provider.
export const PROVIDERS: readonly Provider[] = [claudeProvider, chatgptProvider, commandcodeProvider];
