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
        (r"/policies/(\d{1,18})(?:/|$)", "policy"),
        (r"/mcp/servers/(\d{1,18})(?:/|$)", "mcp_server"),
        (r"/mcp/permissions/(\d{1,18})$", "mcp_permission"),
    ]
]
# 번호가 아니라 이름이 주소에 그대로 있는 것
NAMED_PATH = re.compile(r"/(aliases|providers|models)/(.+?)(?:/key|/fallbacks)?$")

# 대상이 무엇인지. 이름만으로는 직원인지 팀인지 알기 어려워 함께 보여준다
KINDS = {
    "team": "팀",
    "account": "직원",
    "position": "직위",
    "key": "Prism 키",
    "service": "서비스",
    "item": "검사 대상",
    "guardrail": "가드레일",
    "policy": "정책",
    "mcp_server": "MCP 서버",
    "mcp_permission": "MCP 서버",
    "budget_request": "직원",
    "exception": "직원",
    "review": "보안총괄",
    "task": "보안총괄",
    "aliases": "별칭",
    "providers": "AI 회사",
    "models": "모델",
    "export": "화면",
}
SOCIAL_PATH = re.compile(r"/login-settings/socials/(google|microsoft)")
SOCIAL_NAMES = {"google": "구글", "microsoft": "마이크로소프트"}
# 새로 만들어서 번호가 아직 없는 것. 이름은 보낸 내용에 있다
NEW_KINDS = {
    "/teams": "team",
    "/accounts": "account",
    "/positions": "position",
    "/guardrails": "guardrail",
    "/policies": "policy",
    "/mcp/servers": "mcp_server",
    "/guardrails/suggest": "item",
}
# 가리키는 것이 지워져 이름을 모를 때의 종류. 번호가 직원이 아니라 신청이나 권한의 것이다
GONE_KINDS = {
    "budget_request": "예산 신청",
    "exception": "보안 예외 신청",
    "mcp_permission": "MCP 권한",
}
# 어떤 기록인지 알려 주는 분류. 위에서부터 처음 맞는 것을 쓴다
CATEGORIES = [
    (re.compile(pattern), category)
    for pattern, category in [
        (r"/login-settings/|/teams/\d+/tool-login$", "로그인"),
        (r"/(guardrails|security|security-exceptions)(/|$)", "보안"),
        (r"/(policies|company-policy)(/|$)", "정책"),
        (r"/mcp/", "MCP"),
        (
            r"/budgets/|.*/budget-requests/|/services/\d+/(billing|saving|saved-answers)",
            "예산",
        ),
        (r"/teams/\d+/restore$", "정책"),
        (r"/teams/.*/(limits?|employee-limit|org-budget|budget-moves)$", "예산"),
        (r"/(models|aliases|providers|router)(/|$)", "AI 모델"),
        (r"/teams/\d+/keys(/|$)", "Prism 키"),
        (r"/(teams|accounts|positions)(/|$)", "조직"),
        (r"/exports$", "내보내기"),
    ]
]
# 회사 전체에 적용되는 설정
WHOLE = (
    "/login-settings/",
    "/router/",
    "/accounts/import",
    "/teams/import",
    "/budgets/",
    "/company-policy",
)

NAMES = {
    "team": "SELECT id, name FROM teams WHERE id = ANY(%s)",
    "account": "SELECT id, name FROM login_accounts WHERE id = ANY(%s)",
    "position": "SELECT id, name FROM positions WHERE id = ANY(%s)",
    "key": "SELECT id, name FROM api_keys WHERE id = ANY(%s)",
    "service": "SELECT id, name FROM services WHERE id = ANY(%s)",
    "item": "SELECT id, name FROM guardrail_items WHERE id = ANY(%s)",
    "guardrail": "SELECT id, name FROM guardrails WHERE id = ANY(%s)",
    "policy": "SELECT id, name FROM policies WHERE id = ANY(%s)",
    "mcp_server": "SELECT id, display_name FROM mcp_servers WHERE id = ANY(%s)",
    "mcp_permission": """
        SELECT p.id, s.display_name FROM mcp_permissions p
        JOIN mcp_servers s ON s.id = p.server_id WHERE p.id = ANY(%s)
    """,
    "budget_request": """
        SELECT r.id, a.name FROM budget_requests r
        JOIN login_accounts a ON a.id = r.account_id WHERE r.id = ANY(%s)
    """,
    "exception": """
        SELECT e.id, a.name FROM security_exceptions e
        JOIN login_accounts a ON a.id = e.account_id WHERE e.id = ANY(%s)
    """,
    # 예외를 신청한 검사 대상. 예: 전화번호, 카드번호
    "exception_items": """
        SELECT exception_id, string_agg(item, ', ' ORDER BY item)
        FROM security_exception_items WHERE exception_id = ANY(%s)
        GROUP BY exception_id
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
    "parent_id": ("상위 조직", "team"),
    "position_id": ("직위", "position"),
    "account_id": ("직원", "account"),
    "to_id": ("받는 조직", "team"),
}
LIMITS = {
    "monthly_budget_usd": "월 예산",
    "org_budget_usd": "조직 예산",
    "monthly_limit_usd": "월 한도",
    "default_user_limit_usd": "기본 한도",
}
MONEY = {
    "approved_usd": "승인 금액",
    "amount_usd": "신청 금액",
    "input_price": "입력 요금",
    "output_price": "출력 요금",
}
SWITCHES = {
    "is_enabled": ("상태", "켜기", "끄기"),
    "enabled": ("상태", "켜기", "끄기"),
    "is_on": ("상태", "켜기", "끄기"),
    "is_active": ("계정", "사용", "사용 중지"),
    "is_password_on": ("비밀번호 로그인", "켜기", "끄기"),
    "is_company_on": ("회사 로그인", "켜기", "끄기"),
    "is_personal_allowed": ("개인 Gmail", "허용", "차단"),
    "is_masked": ("이름·사번·연락처", "가림", "가리지 않음"),
}
NUMBERS = {
    "requests_per_minute": ("분당 요청", "회"),
    "tokens_per_minute": ("분당 토큰", "토큰"),
    "expires_in_days": ("사용 기간", "일"),
    "overlap_hours": ("이전 키 유지", "시간"),
    "answer_reuse_minutes": ("답변 저장", "분"),
    "keep_turns": ("긴 대화에서 남길 질문", "개"),
    "level": ("단계", ""),
    "days": ("기간", "일"),
    "count": ("건수", "건"),
}
CHOICES = {
    "file": (
        "형식",
        {
            "hwpx": "한글",
            "xlsx": "엑셀",
            "pdf": "PDF",
            "docx": "워드",
            "csv": "CSV",
            "print": "인쇄",
        },
    ),
    "sends_to": ("보낼 곳", {"internal": "사내 AI", "external": "외부 AI"}),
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
        "초과 시",
        {"block": "막기", "downgrade": "모델 전환", "notify": "알림만"},
    ),
    "answer_reuse": (
        "답변 재사용",
        {"off": "끄기", "same": "같은 질문", "similar": "말투만 다른 질문까지"},
    ),
    "billed_to": (
        "비용 부담",
        {"owner_team": "서비스 팀", "user_team": "직원 소속 팀"},
    ),
}
TEXTS = {
    "name": "이름",
    "employee_no": "사번",
    "email": "이메일",
    "result": "처리",
    "category": "분류",
    "display_name": "이름",
    "low_cost_alias": "전환 모델",
    "issuer": "주소",
    "company": "회사",
    "url": "주소",
    "comment": "사유",
    "reason": "사유",
    "conditions": "조회 조건",
}
COUNTS = {
    "guardrail_ids": ("가드레일", "개"),
    "aliases": ("사용 모델", "개"),
    "tools": ("도구를 고른 서버", "개"),
    "result_guardrail_ids": ("결과 검사 가드레일", "개"),
    "rows": ("명단", "줄"),
    "gone": ("명단에 없음", "건"),
    "accounts": ("계정", "명"),
    "items": ("검사 대상", "개"),
    "allowed_tools": ("허용 도구", "개"),
    "denied_tools": ("막은 도구", "개"),
}

# 저장된 작업 이름 → 목록에 보일 짧은 이름. 없으면 저장된 이름을 그대로 쓴다
LABELS = {
    "보안 예외 관리자 승인": "보안 예외 승인",
    "보안 예외 관리자 반려": "보안 예외 반려",
    "보안 예외 바로 끝내기": "보안 예외 종료",
    "보안 다시 열기": "보안 처리 취소",
    "계정 여러 개 등록": "계정 일괄 등록",
    "계정의 팀, 직위, 사용 여부 변경": "계정 변경",
    "비밀번호 만들기, 재설정": "비밀번호 재설정",
    "회사 계정 연결 끊기": "회사 계정 해제",
    "콘솔 역할 변경": "역할 변경",
    "직원 명단 미리 보기": "명단 미리 보기",
    "직원 명단 올리기": "명단 등록",
    "조직도 올리기": "조직도 등록",
    "예산 올리기": "예산 일괄 등록",
    "회사 로그인 연결 정보 변경": "회사 로그인 변경",
    "로그인 방식 켜고 끄기": "로그인 방식 변경",
    "회사 로그인 연결 시험": "회사 로그인 시험",
    "구글·마이크로소프트 연결 정보 변경": "로그인 연결 변경",
    "구글·마이크로소프트 연결 시험": "로그인 연결 시험",
    "팀 이름 바꾸기": "팀 이름 변경",
    "팀 지우기": "팀 삭제",
    "위 조직 정하기": "상위 조직 변경",
    "팀 한도 바꾸기": "팀 한도 변경",
    "조직 전체 예산 정하기": "조직 예산 변경",
    "키 한도 바꾸기": "키 한도 변경",
    "서비스 한도 정하기": "서비스 한도 변경",
    "서비스의 비용을 낼 팀 정하기": "비용 부담 변경",
    "서비스의 비용 줄이기 정하기": "비용 줄이기 변경",
    "직원 한도 정하기": "직원 한도 변경",
    "팀원의 기본 한도 정하기": "기본 한도 변경",
    "모델 지우기": "모델 삭제",
    "별칭을 만들거나 다른 모델로 옮기기": "별칭 연결",
    "별칭 지우기": "별칭 삭제",
    "대체 순서 정하기": "대체 순서 변경",
    "Auto Router 설정 바꾸기": "Auto Router 변경",
    "업스트림 MCP 서버 연결 시험 및 도구 목록 동기화": "MCP 도구 동기화",
    "MCP 접근 권한 정책 추가": "MCP 권한 추가",
    "MCP 접근 권한 정책 수정": "MCP 권한 수정",
    "MCP 접근 권한 정책 삭제": "MCP 권한 삭제",
    "항목 만들기": "검사 대상 추가",
    "항목 고치기": "검사 대상 수정",
    "항목 지우기": "검사 대상 삭제",
    "가드레일 만들기": "가드레일 추가",
    "가드레일 저장": "가드레일 수정",
    "가드레일 지우기": "가드레일 삭제",
    "정책 목록의 순서 바꾸기": "정책 순서 변경",
    "전사 정책 저장": "전사 정책 수정",
    "정책 만들기": "정책 추가",
    "정책 저장": "정책 수정",
    "정책 지우기": "정책 삭제",
}
# 켰는지 껐는지를 이름에 바로 적는 작업 → (보낸 항목, 켰을 때, 껐을 때)
SWITCH_LABELS = {
    "정책 켜고 끄기": ("is_on", "정책 켜기", "정책 끄기"),
    "모델 켜고 끄기": ("is_enabled", "모델 켜기", "모델 끄기"),
    "키 켜고 끄기": ("is_enabled", "키 켜기", "키 끄기"),
    "팀의 개발 도구 로그인 켜기, 끄기": (
        "is_on",
        "개발 도구 로그인 켜기",
        "개발 도구 로그인 끄기",
    ),
    "구글·마이크로소프트 로그인 켜고 끄기": ("is_on", "로그인 켜기", "로그인 끄기"),
    "계정의 팀, 직위, 사용 여부 변경": ("is_active", "계정 중지 해제", "계정 중지"),
}

# 목록의 내용 칸에 쓰는 짧은 말. {}에 값이 들어간다. 없으면 "이름 값"으로 적는다
SHORT = {
    "start_on": "{}",
    "comment": "{}",
    "reason": "{}",
    "role": "{}",
    "result": "{}",
    "team_id": "{}",
    "position_id": "{}",
    "account_id": "{}",
    "approved_usd": "{}",
    "amount_usd": "{}",
    "rows": "{}",
    "accounts": "{}",
    "gone": "{}",
    "name": "{}",
    "employee_no": "{}",
    "is_enabled": "{}",
    "enabled": "{}",
    "is_on": "{}",
    "allowed_aliases": "모델 {}",
    "billed_to": "{} 부담",
    "provider": "{}",
    "models": "{}",
    "url": "{}",
    "issuer": "{}",
    "category": "{}",
    "suspended_through": "{}까지",
    "expires_in_days": "{} 사용",
    "overlap_hours": "이전 키 {} 유지",
    "monthly_budget_usd": "월 {}",
    "org_budget_usd": "월 {}",
    "monthly_limit_usd": "월 {}",
    "default_user_limit_usd": "한 명당 월 {}",
    "requests_per_minute": "분당 {}",
    "tokens_per_minute": "분당 {}",
    "low_cost_alias": "초과 시 {} 전환",
    "file": "{}",
    "count": "{}",
    "conditions": "{}",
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


def _switch(action: dict) -> tuple[str, str] | None:
    """(보낸 항목, 이름). 그 항목을 참이나 거짓으로 보내지 않았으면 None이다."""
    field, on, off = SWITCH_LABELS.get(action["action"], ("", "", ""))
    sent = action["details"]
    if not isinstance(sent, dict) or type(sent.get(field)) is not bool:
        return None
    return field, on if sent[field] else off


def label_of(action: dict) -> str:
    """작업의 짧은 이름. 예: 계정의 팀, 직위, 사용 여부 변경 → 계정 중지"""
    if found := _switch(action):
        return found[1]
    return LABELS.get(action["action"], action["action"])


def category_of(path: str) -> str:
    """어떤 기록인지. 예: 조직, 예산, 보안"""
    return next((name for rule, name in CATEGORIES if rule.match(path)), "기타")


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
                if found[0] == "exception":
                    wanted["exception_items"].add(found[1])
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
        gone = f"{GONE_KINDS.get(kind, KINDS[kind])} {key}번"
        return self.names.get((kind, key)) or gone

    def target(self, action: dict) -> tuple[str, str] | None:
        """무엇에 한 일인지 (종류, 이름). 기록에서 알 수 없으면 None이다."""
        path, sent = action["path"], action["details"]
        if found := _in_path(path):
            kind = KINDS[found[0]]
            if found not in self.names:
                kind = GONE_KINDS.get(found[0], kind)
            return kind, self._name(*found)
        if found := NAMED_PATH.match(path):
            return KINDS[found[1]], unquote(found[2])
        if found := SOCIAL_PATH.match(path):
            return "로그인", SOCIAL_NAMES[found[1]]
        if path.startswith(WHOLE):
            return "", "회사 전체"
        kind, name = (
            self._sent_target(path, sent) if isinstance(sent, dict) else ("", "")
        )
        return (KINDS[kind], name) if name else None

    def _sent_target(self, path: str, sent: dict) -> tuple[str, str]:
        """주소에 번호가 없을 때 보낸 내용에서 찾은 대상"""
        if _is_id(sent.get("server_id")):
            return "mcp_server", self._name("mcp_server", sent["server_id"])
        if isinstance(ids := sent.get("account_ids"), list):
            return "account", _list(
                [self._name("account", i) for i in ids if _is_id(i)]
            )
        if "task_id" in sent:
            return "task", self.names.get(("task", str(sent["task_id"])), "")
        if path == "/exports":
            return "export", str(sent.get("page", ""))
        if path == "/models":
            return "models", f"{sent.get('provider')}/{sent.get('model')}"
        for field, kind in (("accounts", "account"), ("items", "item")):
            if path in ("/accounts/batch", "/guardrails/items") and isinstance(
                rows := sent.get(field), list
            ):
                return kind, _list(
                    [str(r.get("name")) for r in rows if type(r) is dict]
                )
        name = sent.get("display_name") or sent.get("name")
        return NEW_KINDS.get(path, ""), (
            name if path in NEW_KINDS and isinstance(name, str) else ""
        )

    def facts(self, action: dict) -> list[tuple[str, str]]:
        """보낸 내용을 (이름, 값)으로. 뜻을 아는 항목만 적고 나머지는 원본에서 본다."""
        sent = action["details"]
        if not isinstance(sent, dict):
            return []
        items = self._exception_items(action)
        return [("검사 대상", items)] * bool(items) + [
            (label, value) for _, label, value in self._read(action)
        ]

    def _exception_items(self, action: dict) -> str:
        found = _in_path(action["path"])
        if not found or found[0] != "exception":
            return ""
        return self.names.get(("exception_items", found[1]), "")

    def summary(self, action: dict) -> str:
        """목록의 내용 칸에 적을 한 줄. 예: 월 $1,500 · 초과 시 chat-fast 전환"""
        read = self._read(action)
        if action["action"] == "보안 예외 관리자 승인" and not (
            failure_of(action["status_code"])
            or any(field == "start_on" for field, _, _ in read)
        ):
            # 기간을 줄이지 않고 승인하면 기간을 보내지 않는다
            read = [("start_on", "기간", "신청한 기간 그대로"), *read]
        fields = {field for field, _, _ in read}
        items = self._exception_items(action)
        words = [items] if items else []
        for field, label, value in read:
            if field == "on_limit" and "low_cost_alias" in fields:
                continue  # 전환할 모델에 함께 적는다
            if value in ("한도 없음", "없음"):
                words.append(value if value == "한도 없음" else f"{label} 없음")
            elif label == "분류":
                words.append(value)
            elif action["action"] == "팀 이름 바꾸기":
                words.append(f"새 이름 {value}")
            elif field in IDS and action["method"] == "PATCH":
                words.append(f"{label} {value}")  # 무엇을 바꿨는지 적는다
            else:
                words.append(SHORT.get(field, label + " {}").replace("{}", value))
        return " · ".join(words)

    def _read(self, action: dict) -> list[tuple[str, str, str]]:
        """(보낸 항목, 이름, 값)"""
        sent = action["details"]
        if not isinstance(sent, dict):
            return []
        _, target = self.target(action) or ("", "")
        year = action["created_at"].year
        switch = _switch(action)
        found = []
        for field, value in sent.items():
            if switch and field == switch[0]:
                continue  # 작업 이름에 적혀 있다
            try:
                fact = self._fact(field, value, action, year)
            except (ValueError, TypeError, KeyError, InvalidOperation):
                # 형식이 틀려 거절된 값. 까닭을 알 수 있게 보낸 그대로 적는다
                fact = (self._label(field), str(value))
            # 대상 칸에 있는 이름은 또 적지 않는다
            if fact and (fact[1] != target or action["action"] == "팀 이름 바꾸기"):
                found.append((field, fact[0], fact[1][:200]))
        return found

    @staticmethod
    def _label(field: str) -> str:
        if field in ("start_on", "end_on", "suspended_through"):
            return "시작일" if field == "start_on" else "종료일"
        if field in ("provider", "models", "allowed_aliases"):
            return "모델"
        if field in LIMITS | MONEY | TEXTS:
            return (LIMITS | MONEY | TEXTS)[field]
        return (IDS | SWITCHES | NUMBERS | CHOICES | COUNTS)[field][0]

    def _fact(
        self, field: str, value, action: dict, year: int
    ) -> tuple[str, str] | None:
        sent, path, is_new = (
            action["details"],
            action["path"],
            action["method"] == "POST",
        )
        if path == "/company-policy" and field != "reason":
            # 바꾸지 않은 것까지 모두 보낸다. 바꾼 것은 정책 변경 기록에 있다
            return None
        if field == "kind" and path.endswith("/restore"):
            return "되돌린 값", {"budget": "예산", "org": "상위 조직"}[value]
        if field == "amount_usd" and path.endswith("/budget-moves"):
            return "이동 금액", _money(value)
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
        if field == "models" and value == []:
            return "대체 순서", "없음"
        if value is None or value == "" or value == []:
            return None
        if is_new and (
            field == "enabled" or (field == "name" and "display_name" in sent)
        ):
            return None  # 켜진 채로 만들어지고, 보이는 이름은 대상 칸에 있다
        if field == "start_on" and "end_on" in sent:
            start, end = _day(value, year), _day(sent["end_on"], year)
            if start == end:
                return "기간", start
            month = start.rsplit(" ", 1)[0] + " "
            return "기간", f"{start}~{end.removeprefix(month)}"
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
        if field in ("rows", "gone"):
            is_people = path.startswith("/accounts/")
            count = f"{len(value)}{'명' if is_people else '개 조직'}"
            if field == "rows":
                return "명단", count
            if path.endswith("/preview"):
                return None  # 미리 보기만 하고 바꾸지 않았다
            return "명단에 없음", f"{count} {'퇴사 처리' if is_people else '폐지'}"
        if field == "provider":
            return "모델", f"{value}/{sent.get('model')}"
        if field == "models":
            names = [f"{model['provider']}/{model['model']}" for model in value]
            return "대체 순서", " → ".join(names)
        if field == "allowed_aliases":
            return "쓸 수 있는 모델", ", ".join(map(str, value))
        if field == "items" and "category" in value[0]:
            return "분류", ", ".join(dict.fromkeys(item["category"] for item in value))
        if field in COUNTS:
            label, unit = COUNTS[field]
            return label, f"{len(value)}{unit}"
        if field in TEXTS:
            return TEXTS[field], str(value)
        return None
