import { describe, expect, it } from "vitest";
import { parseRepoInput } from "./github";
import {
  formatPromptWithContext,
  isIgnoredPath,
  parseGitHead,
  parseGitHubRemote,
  sanitizeRefLabel,
} from "./workspace";

describe("workspace utilities", () => {
  it("ignores build, dependency, and binary paths", () => {
    expect(isIgnoredPath("node_modules/react/index.js")).toBe(true);
    expect(isIgnoredPath(".git/HEAD")).toBe(true);
    expect(isIgnoredPath("assets/logo.png")).toBe(true);
    expect(isIgnoredPath("gateway-api/chat.go")).toBe(false);
    expect(isIgnoredPath("src/App.tsx")).toBe(false);
  });

  it("parses .git/HEAD branch refs and detached hashes", () => {
    expect(parseGitHead("ref: refs/heads/feat/client-chatbot\n")).toBe("feat/client-chatbot");
    expect(parseGitHead("038f6524abcd1234\n")).toBe("038f652");
  });

  it("parses GitHub remote URLs and repo slugs", () => {
    expect(parseGitHubRemote("https://github.com/five-kind-potatoes/prism.git")).toEqual({
      owner: "five-kind-potatoes",
      repo: "prism",
    });
    expect(parseGitHubRemote("git@github.com:five-kind-potatoes/prism.git")).toEqual({
      owner: "five-kind-potatoes",
      repo: "prism",
    });
    expect(parseRepoInput("five-kind-potatoes/prism")).toEqual({
      owner: "five-kind-potatoes",
      repo: "prism",
    });
    expect(parseRepoInput("https://github.com/five-kind-potatoes/prism/")).toEqual({
      owner: "five-kind-potatoes",
      repo: "prism",
    });
  });

  it("sanitizes reference labels to <= 100 chars without control chars", () => {
    expect(sanitizeRefLabel("src/app\n.tsx")).toBe("src/app.tsx");
    expect(sanitizeRefLabel("a".repeat(150)).length).toBe(100);
  });

  it("formats attached files cleanly ahead of user prompt", () => {
    const out = formatPromptWithContext("이 함수 리뷰해줘", [
      { id: "gateway-api/auth.go", version: "feat/mvp", text: "package main", source: "local" },
    ]);
    expect(out).toContain("gateway-api/auth.go");
    expect(out).toContain("package main");
    expect(out).toContain("이 함수 리뷰해줘");
  });
});
