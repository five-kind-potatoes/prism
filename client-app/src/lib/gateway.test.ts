import { describe, expect, it } from "vitest";
import type { ChatMessage } from "../types";
import {
  buildRequestMessages,
  mapGatewayError,
  maskedNoteOf,
  parseSseDataPayload,
  pickAvailableAlias,
  SseParser,
} from "./gateway";

describe("maskedNoteOf", () => {
  it("종류별 건수를 한 줄로 바꾸고, 가린 것이 없으면 안내하지 않는다", () => {
    const header = new URLSearchParams({ 전화번호: "2", "R&D 번호": "1" }).toString();
    expect(maskedNoteOf(header)).toBe("전화번호 2건, R&D 번호 1건 가림");
    expect(maskedNoteOf(null)).toBeUndefined();
  });
});

describe("SseParser", () => {
  it("handles chunked SSE frames and CRLF line endings", () => {
    const parser = new SseParser();
    expect(parser.feed('data: {"choices":[{"delta":{"content":"안녕"}}]}\r\n')).toEqual([]);
    expect(parser.feed('\r\ndata: {"choices":[{"delta":{"con')).toEqual([
      '{"choices":[{"delta":{"content":"안녕"}}]}',
    ]);
    expect(parser.feed('tent":"하세요"}}]}\n\ndata: [DONE]\n\n')).toEqual([
      '{"choices":[{"delta":{"content":"하세요"}}]}',
      "[DONE]",
    ]);
  });
});

describe("parseSseDataPayload", () => {
  it("detects [DONE], content deltas, usage, and prism restart events", () => {
    expect(parseSseDataPayload("[DONE]")).toEqual({ done: true });

    const restartEvent = parseSseDataPayload(
      JSON.stringify({
        id: "req_1",
        model: "claude-haiku-5-5",
        choices: [],
        prism: { event: "restart" },
      }),
    );
    expect(restartEvent.restart).toBe(true);
    expect(restartEvent.model).toBe("claude-haiku-5-5");

    const usageEvent = parseSseDataPayload(
      JSON.stringify({
        model: "gpt-6-luna",
        choices: [],
        usage: { prompt_tokens: 12, completion_tokens: 24, total_tokens: 36 },
      }),
    );
    expect(usageEvent.usage?.total_tokens).toBe(36);
  });

  it("extracts inline stream errors", () => {
    const errEvent = parseSseDataPayload(
      JSON.stringify({
        error: { code: "stream_interrupted", message: "답변이 도중에 끊겼습니다" },
      }),
    );
    expect(errEvent.error?.code).toBe("stream_interrupted");
  });
});

describe("buildRequestMessages", () => {
  it("excludes PII-blocked user messages and error assistant messages", () => {
    const history: ChatMessage[] = [
      { id: "1", role: "user", content: "안녕", createdAt: 1, status: "done" },
      { id: "2", role: "assistant", content: "안녕하세요!", createdAt: 2, status: "done" },
      {
        id: "3",
        role: "user",
        content: "900101-1234567 확인해줘",
        createdAt: 3,
        status: "done",
        excludedFromHistory: true,
      },
      { id: "4", role: "assistant", content: "", createdAt: 4, status: "error" },
      { id: "5", role: "user", content: "연차 규정 알려줘", createdAt: 5, status: "done" },
    ];

    expect(buildRequestMessages(history)).toEqual([
      { role: "user", content: "안녕" },
      { role: "assistant", content: "안녕하세요!" },
      { role: "user", content: "연차 규정 알려줘" },
    ]);
  });
});

describe("mapGatewayError", () => {
  it("marks personal_info_blocked to be excluded from history", () => {
    const info = mapGatewayError(400, "personal_info_blocked", "주민등록번호 차단");
    expect(info.excludeFromHistory).toBe(true);
    expect(info.code).toBe("personal_info_blocked");
  });

  it("parses Retry-After header for rate_limited errors", () => {
    const info = mapGatewayError(429, "rate_limited", "한도 초과", "18");
    expect(info.retryAfterSec).toBe(18);
  });

  it("handles budget_exceeded cleanly", () => {
    const info = mapGatewayError(402, "budget_exceeded", "예산 초과");
    expect(info.status).toBe(402);
    expect(info.title).toContain("예산");
  });

  it("서비스 한도 초과는 팀 예산 초과와 다르게 안내한다", () => {
    const info = mapGatewayError(402, "service_limit_exceeded", "한도 초과");
    expect(info.title).toContain("챗봇의 한도");
  });

  it("위 조직의 예산 초과는 팀 예산 초과와 다르게 안내한다", () => {
    expect(mapGatewayError(402, "org_budget_exceeded", "예산 초과").title).toContain("본부의 예산");
  });

  it("직원 한도 초과는 팀 예산이 아니라 개인 한도라고 안내한다", () => {
    const info = mapGatewayError(402, "employee_limit_exceeded", "한도 초과");
    expect(info.title).toContain("개인 한도");
    expect(info.guidance).toContain("한도 신청");
    expect(mapGatewayError(403, "employee_team_missing", "팀 없음").title).toContain("비용을 낼 팀");
  });
});

describe("pickAvailableAlias", () => {
  it("returns empty string when no models are provided", () => {
    expect(pickAvailableAlias([], ["prism-fast", "prism-smart"])).toBe("");
  });

  it("picks the first preferred alias that exists in server aliases", () => {
    expect(pickAvailableAlias(["prism-smart", "prism-fast"], ["prism-deleted", "prism-fast"])).toBe(
      "prism-fast",
    );
  });

  it("falls back to the first available alias when none of the preferred aliases exist", () => {
    expect(pickAvailableAlias(["prism-custom"], ["prism-fast", "prism-smart"])).toBe(
      "prism-custom",
    );
  });
});
