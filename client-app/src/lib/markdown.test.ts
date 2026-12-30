import { describe, expect, it, vi } from "vitest";

// DOMPurify는 브라우저에서만 동작한다. 여기서는 마크다운을 HTML로 바꾸는 것만 확인한다
vi.mock("dompurify", () => ({ default: { sanitize: (html: string) => html } }));

import { renderMarkdownHtml } from "./markdown";

describe("renderMarkdownHtml", () => {
  it("이메일과 주소가 든 답변을 링크로 그린다", () => {
    const email = renderMarkdownHtml("이메일이 **tumbler@example.com**이 맞나요?");
    expect(email).toContain('href="mailto:tumbler@example.com"');
    expect(email).toContain(">tumbler@example.com</a>");

    expect(renderMarkdownHtml("https://example.com")).toContain('href="https://example.com"');
    expect(renderMarkdownHtml("[**안내** 문서](https://example.com)")).toContain("<strong>안내</strong> 문서</a>");
  });
});
