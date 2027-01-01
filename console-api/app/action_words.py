"""작업 기록의 주소와 보낸 내용(JSON)을 사람이 읽는 말로 바꾼다.

기록은 고치지 않고 보여줄 때만 바꾼다. 이름은 지금 쓰는 이름이다. 그 뒤에 지워졌으면 번호로 적는다.
"""

import re
from collections import defaultdict
from datetime import date
from decimal import Decimal, InvalidOperation
from urllib.parse import unquote

from psycopg import Connection

# 주소에서 대상을 찾는 규칙. 위에서부터 처음 맞는 것을 쓴다
PATHS = [
    (re.compile(pattern), kind)
    for pattern, kind in [
        (r"/teams/\d+/budget-requests/(\d{1,18})/", "budget_request"),
        (r"/teams/\d+/keys/(\d{1,18})/", "key"),
        (r"/teams/\d+/services/(\d{1,18})/", "service"),
        (r"/teams/\d+/employees/(\d{1,18})/", "account"),
        (r"/teams/(\d{1,18})(?:/|$)", "team"),
        (r"/services/(\d{1,18})/", "service"),
        (r"/accounts/(\d{1,18})(?:/|$)", "account"),
        (r"/positions/(\d{1,18})$", "position"),
        (r"/security-exceptions/(\d{1,18})/", "exception"),
        (r"/security/reviews/(\d{1,18})/", "review"),
        (r"/guardrails/items/(\d{1,18})$", "item"),
        (r"/guardrails/(\d{1,18})$", "guardrail"),
        (r"/mcp/servers/(\d{1,18})(?:/|$)", "mcp_server"),
        (r"/mcp/permissions/(\d{1,18})$", "mcp_permission"),
    ]
]
# 번호가 아니라 이름이 주소에 그대로 있는 것
NAMED_PATH = re.compile(r"/(?:aliases|providers|models)/(.+?)(?:/key|/fallbacks)?$")

NAMES = {
    "team": "SELECT id, name FROM teams WHERE id = ANY(%s)",
    "account": "SELECT id, name FROM login_accounts WHERE id = ANY(%s)",
    "position": "SELECT id, name FROM positions WHERE id = ANY(%s)",
    "key": "SELECT id, name FROM api_keys WHERE id = ANY(%s)",
    "service": "SELECT id, name FROM services WHERE id = ANY(%s)",
    "item": "SELECT id, name FROM guardrail_items WHERE id = ANY(%s)",
    "guardrail": "SELECT id, name FROM guardrails WHERE id = ANY(%s)",
    "mcp_server": "SELECT id, display_name FROM mcp_servers WHERE id = ANY(%s)",
    "mcp_permission": """
        SELECT p.id, s.display_name FROM mcp_permissions p
        JOIN mcp_servers s ON s.id = p.server_id WHERE p.id = ANY(%s)
    """,
    "budget_request": """
        SELECT r.id, a.name FROM budget_requests r
        JOIN login_accounts a ON a.id = r.account_id WHERE r.id = ANY(%s)
    """,
    # 예: 김지훈 · 전화번호, 카드번호
    "exception": """
        SELECT e.id, concat_ws(' · ', a.name, (
            SELECT string_agg(item, ', ' ORDER BY item)
            FROM security_exception_items WHERE exception_id = e.id))
        FROM security_exceptions e
        JOIN login_accounts a ON a.id = e.account_id WHERE e.id = ANY(%s)
    """,
    "review": "SELECT id, task->>'title' FROM security_reviews WHERE id = ANY(%s)",
    "task": """
        SELECT DISTINCT ON (task_id) task_id, task->>'title'
        FROM security_reviews WHERE task_id = ANY(%s) ORDER BY task_id, id DESC
    """,
}

# 번호로 보낸 항목 → (보여줄 이름, 종류)
IDS = {
    "team_id": ("팀", "team"),
    "parent_id": ("위 조직", "team"),
    "position_id": ("직위", "position"),
    "account_id": ("직원", "account"),
}
LIMITS = {
    "monthly_budget_usd": "월 예산",
    "org_budget_usd": "조직 전체 예산",
    "monthly_limit_usd": "월 한도",
    "default_user_limit_usd": "기본 한도",
}
MONEY = {"approved_usd": "승인 금액", "amount_usd": "신청 금액"}
SWITCHES = {
    "is_enabled": ("상태", "켜기", "끄기"),
    "enabled": ("상태", "켜기", "끄기"),
    "is_on": ("상태", "켜기", "끄기"),
    "is_active": ("계정", "사용", "사용 중지"),
    "is_password_on": ("비밀번호 로그인", "켜기", "끄기"),
    "is_company_on": ("회사 로그인", "켜기", "끄기"),
}
NUMBERS = {
    "requests_per_minute": ("분당 요청", "회"),
    "tokens_per_minute": ("분당 토큰", "개"),
    "expires_in_days": ("사용 기간", "일"),
    "overlap_hours": ("이전 키 유지", "시간"),
    "level": ("단계", ""),
    "days": ("기간", "일"),
}
CHOICES = {
    "role": (
        "역할",
        {
            "admin": "전체 관리자",
            "org_manager": "조직 관리자",
            "budget_manager": "예산 관리자",
            "developer": "개발자",
            "security_admin": "보안 관리자",
            "auditor": "감사자",
            "employee": "일반 사용자",
        },
    ),
    "on_limit": (
        "예산을 넘으면",
        {"block": "막기", "downgrade": "저렴한 모델로", "notify": "알림만"},
    ),
    "billed_to": (
        "비용 부담",
        {"owner_team": "서비스를 만든 팀", "user_team": "쓰는 직원의 팀"},
    ),
}
TEXTS = {
    "name": "이름",
    "employee_no": "사번",
    "email": "이메일",
    "result": "처리",
    "low_cost_alias": "저렴한 모델",
    "issuer": "주소",
    "url": "주소",
    "comment": "사유",
    "reason": "사유",
}
COUNTS = {
    "rows": ("올린 줄", "줄"),
    "accounts": ("계정", "명"),
    "items": ("검사 대상", "개"),
    "allowed_tools": ("허용 도구", "개"),
    "denied_tools": ("막은 도구", "개"),
}

FAILURES = {
    400: "잘못된 요청",
    401: "로그인 필요",
    403: "권한 없음",
    404: "대상 없음",
    409: "처리할 수 없는 상태",
    422: "입력값 오류",
    429: "요청이 너무 많음",
}


def failure_of(status_code: int | None) -> str | None:
    """실패한 까닭. 서버는 번호만 남기므로 번호로 알 수 있는 만큼만 적는다."""
    if status_code is None or status_code < 400:
        return None
    return FAILURES.get(
        status_code, "서버 오류" if status_code >= 500 else "처리 못 함"
    )


def _is_id(value) -> bool:
    return type(value) is int and 0 < value < 2**63


def _in_path(path: str) -> tuple[str, int] | None:
    for pattern, kind in PATHS:
        if found := pattern.match(path):
            return kind, int(found[1])
    return None


def _day(text: str, year: int) -> str:
    day = date.fromisoformat(text)
    return f"{f'{day.year}년 ' * (day.year != year)}{day.month}월 {day.day}일"


def _money(value) -> str:
    amount = Decimal(str(value))
    # 1e999999 같은 값은 그대로 적으면 글자가 끝없이 길어진다
    if not amount.is_finite() or abs(amount) >= 10**12:
        raise ValueError(value)
    text = f"{amount:,.6f}".rstrip("0").rstrip(".")
    whole, _, cents = text.partition(".")
    return f"${whole}.{cents.ljust(2, '0')}" if cents else f"${whole}"


def _list(names: list[str]) -> str:
    """예: 김지훈, 이서연 외 3"""
    rest = len(names) - 2
    return ", ".join(names[:2]) + (f" 외 {rest}" if rest > 0 else "")


class Words:
    """작업 여러 건을 한꺼번에 읽어 이름을 종류마다 한 번에 찾는다."""

    def __init__(self, conn: Connection, actions: list[dict]):
        wanted = defaultdict(set)
        for action in actions:
            if found := _in_path(action["path"]):
                wanted[found[0]].add(found[1])
            sent = action["details"]
            if not isinstance(sent, dict):
                continue
            for field, (_, kind) in IDS.items():
                if _is_id(sent.get(field)):
                    wanted[kind].add(sent[field])
            if _is_id(sent.get("server_id")):
                wanted["mcp_server"].add(sent["server_id"])
            if isinstance(sent.get("account_ids"), list):
                wanted["account"].update(filter(_is_id, sent["account_ids"]))
            if isinstance(task := sent.get("task_id"), str) and "\x00" not in task:
                wanted["task"].add(task)
        self.names = {
            (kind, key): name
            for kind, keys in wanted.items()
            for key, name in conn.execute(NAMES[kind], (list(keys),))
        }

    def _name(self, kind: str, key: int) -> str:
        return self.names.get((kind, key)) or f"{key}번(지금 없음)"

    def target(self, action: dict) -> str | None:
        """무엇에 한 일인지. 회사 전체 설정처럼 대상이 따로 없으면 None이다."""
        path, sent = action["path"], action["details"]
        if found := _in_path(path):
            return self._name(*found)
        if found := NAMED_PATH.match(path):
            return unquote(found[1])
        if not isinstance(sent, dict):
            return None
        if _is_id(sent.get("server_id")):
            return self._name("mcp_server", sent["server_id"])
        if isinstance(sent.get("account_ids"), list):
            ids = filter(_is_id, sent["account_ids"])
            return _list([self._name("account", key) for key in ids]) or None
        if "task_id" in sent:
            return self.names.get(("task", str(sent["task_id"])))
        if path == "/models":
            return f"{sent.get('provider')}/{sent.get('model')}"
        for name in (sent.get("display_name"), sent.get("name")):
            if name and isinstance(name, str):
                return name
        if path == "/guardrails/items" and isinstance(sent.get("items"), list):
            items = [item for item in sent["items"] if isinstance(item, dict)]
            return _list([str(item.get("name")) for item in items]) or None
        return None

    def facts(self, action: dict) -> list[tuple[str, str]]:
        """보낸 내용을 (이름, 값)으로. 뜻을 아는 항목만 적고 나머지는 원본에서 본다."""
        sent = action["details"]
        if not isinstance(sent, dict):
            return []
        target, year = self.target(action), action["created_at"].year
        found = []
        for field, value in sent.items():
            try:
                fact = self._fact(field, value, sent, year, action["method"] == "POST")
            except (ValueError, TypeError, InvalidOperation):
                # 형식이 틀려 거절된 값. 까닭을 알 수 있게 보낸 그대로 적는다
                fact = (self._label(field), str(value))
            # 대상 칸에 있는 이름은 또 적지 않는다
            if fact and fact[1] != target:
                found.append((fact[0], fact[1][:200]))
        return found

    @staticmethod
    def _label(field: str) -> str:
        if field in ("start_on", "end_on", "suspended_through"):
            return {"start_on": "시작일", "end_on": "종료일"}.get(field, "중지 종료일")
        if field in LIMITS | MONEY | TEXTS:
            return (LIMITS | MONEY | TEXTS)[field]
        return (IDS | SWITCHES | NUMBERS | CHOICES | COUNTS)[field][0]

    def _fact(
        self, field: str, value, sent: dict, year: int, is_new: bool
    ) -> tuple[str, str] | None:
        if field in LIMITS:
            return LIMITS[field], "한도 없음" if value is None else _money(value)
        if field in IDS:
            label, kind = IDS[field]
            if value is None:
                # 새로 만들 때 비운 칸은 고르지 않은 것이라 적지 않는다
                return None if is_new else (label, "없음")
            if not _is_id(value):
                raise ValueError(value)
            return label, self._name(kind, value)
        if value is None or value == "" or value == []:
            return None
        if field == "start_on" and "end_on" in sent:
            start, end = _day(value, year), _day(sent["end_on"], year)
            return "기간", start if start == end else f"{start}~{end}"
        if field == "end_on" and "start_on" in sent:
            try:
                _day(sent["start_on"], year), _day(value, year)
            except (ValueError, TypeError):
                return "종료일", str(value)
            return None  # 시작일과 함께 적었다
        if field in ("start_on", "end_on", "suspended_through"):
            return self._label(field), _day(value, year)
        if field in MONEY:
            return MONEY[field], _money(value)
        if field in SWITCHES:
            label, on, off = SWITCHES[field]
            if type(value) is not bool:
                raise ValueError(value)
            return label, on if value else off
        if field in NUMBERS:
            label, unit = NUMBERS[field]
            return label, f"{value:,}{unit}"
        if field in CHOICES:
            label, names = CHOICES[field]
            return label, names.get(value, str(value))
        if field in COUNTS:
            label, unit = COUNTS[field]
            return label, f"{len(value)}{unit}"
        if field in TEXTS:
            return TEXTS[field], str(value)
        return None
