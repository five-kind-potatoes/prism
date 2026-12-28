import { describe, expect, it } from "vitest";
import { parseRepoInput } from "./github";
import {
  buildWorkspaceTreeSummary,
  findMatchingWorkspaceFiles,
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
    const out = formatPromptWithContext(
      "이 함수 리뷰해줘",
      [{ id: "gateway-api/auth.go", version: "feat/mvp", text: "package main", source: "local" }],
      "폴더: prism · 총 1개 파일\n- gateway-api/auth.go",
    );
    expect(out).toContain("현재 작업 폴더 구조");
    expect(out).toContain("gateway-api/auth.go");
    expect(out).toContain("package main");
    expect(out).toContain("이 함수 리뷰해줘");
  });

  it("auto-matches mentioned files or falls back to root overview files", () => {
    const files = [
      { path: "README.md", name: "README.md", size: 500, source: "local" as const },
      { path: "gateway-api/auth.go", name: "auth.go", size: 1200, source: "local" as const },
      { path: "client-app/src/App.tsx", name: "App.tsx", size: 2000, source: "local" as const },
    ];

    const byName = findMatchingWorkspaceFiles("auth.go 인증 로직 설명해줘", files);
    expect(byName.map((f) => f.path)).toEqual(["gateway-api/auth.go"]);

    const overview = findMatchingWorkspaceFiles("이 프로젝트 전체 구조 알려줘", files);
    expect(overview.map((f) => f.path)).toEqual(["README.md"]);

    const tree = buildWorkspaceTreeSummary("prism", "feat/mvp", files);
    expect(tree).toContain("폴더: prism (브랜치: feat/mvp)");
    expect(tree).toContain("- gateway-api/auth.go");
  });
});
