import { useMemo } from "react";
import { renderMarkdownHtml } from "../lib/markdown";

interface MarkdownContentProps {
  content: string;
}

export function MarkdownContent({ content }: MarkdownContentProps) {
  const html = useMemo(() => renderMarkdownHtml(content), [content]);

  const handleClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement | null;
    const btn = target?.closest<HTMLButtonElement>(".code-copy-btn");
    if (!btn) return;
    const encoded = btn.dataset.copyCode;
    if (!encoded) return;
    const decoded = decodeURIComponent(encoded);
    navigator.clipboard?.writeText(decoded).then(() => {
      const prev = btn.textContent;
      btn.textContent = "복사됨";
      btn.classList.add("copied");
      window.setTimeout(() => {
        btn.textContent = prev || "복사";
        btn.classList.remove("copied");
      }, 1500);
    });
  };

  return (
    <div
      className="markdown-body"
      onClick={handleClick}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}
