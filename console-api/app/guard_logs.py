"""보안총괄과 보안통계가 함께 세는 기록. 직원의 질문과 AI가 부른 MCP 도구를 한 줄씩 모은다."""

from typing import Literal

Source = Literal["question", "mcp"]

# 막은 것은 is_blocked, 가리고 보낸 것은 is_masked다. 세는 방법은 stats.py와 같다.
# MCP에서 권한이 없어 막은 것과 가드레일을 읽지 못해 막은 것은 찾은 값이 없으므로 빼고 센다.
# tool은 부른 도구다. 직원이 적은 값이 아니라 도구가 돌려준 값 때문에 막았으면 "결과"를 붙인다
GUARD_LOGS = """(
    SELECT *, personal_info IS NOT NULL AND NOT is_blocked AS is_masked
    FROM (
        SELECT 'question' AS source, id, created_at, team_id, api_key_id, user_id,
               personal_info, logged_info, task_name, NULL AS tool,
               error_code IS NOT DISTINCT FROM 'personal_info_blocked' AS is_blocked
        FROM request_logs
        UNION ALL
        SELECT 'mcp', id, created_at, team_id, api_key_id, user_id,
               personal_info, logged_info, NULL,
               server_name || ' · ' || tool_name
                   || CASE WHEN error_code = 'output_personal_info_blocked'
                           THEN ' 결과' ELSE '' END,
               status = 'blocked_guardrail'
                   AND error_code IS DISTINCT FROM 'privacy_check_unavailable'
        FROM mcp_call_logs
    ) both_logs
)"""
