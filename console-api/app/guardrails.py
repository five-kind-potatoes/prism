import json
import re
from datetime import datetime
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, Path, Query, Request
from psycopg import Connection, errors
from psycopg.rows import dict_row
from pydantic import (
    AfterValidator,
    BaseModel,
    ConfigDict,
    Field,
    StringConstraints,
    model_validator,
)

from app.auth import require_admin
from app.db import connect
from app.gateway import AI_ALIAS, ask_gateway

# 권한 목록(NEEDED)에 없어서 전체 관리자만 쓴다
router = APIRouter(
    prefix="/guardrails", dependencies=[Depends(require_admin)], tags=["가드레일"]
)

BuiltIn = Literal[
    "rrn", "card", "key", "phone", "email", "account", "passport", "license"
]
# 기본 제공 항목의 이름. 콘솔 화면의 READY와 같다
BUILT_IN_NAMES: dict[str, str] = {
    "rrn": "주민등록번호",
    "card": "카드번호",
    "key": "비밀 키",
    "phone": "전화번호",
    "email": "이메일",
    "account": "계좌번호",
    "passport": "여권번호",
    "license": "운전면허번호",
}
# request_logs.personal_info에는 게이트웨이가 정한 이름으로 남는다. 키만 이름이 다르다
LOG_NAMES = BUILT_IN_NAMES | {"key": "API 키"}

GuardrailId = Annotated[int, Path(ge=1, lt=2**63)]


def refuse_control(text: str) -> str:
    if any(ord(c) < 32 and c not in "\n\t" for c in text):
        raise ValueError("쓸 수 없는 글자가 있습니다")
    return text


def text(max_length: int, min_length: int = 0):
    rule = StringConstraints(
        strip_whitespace=True, min_length=min_length, max_length=max_length
    )
    return Annotated[str, rule, AfterValidator(refuse_control)]


Name = text(20, 1)
Values = Annotated[list[text(2000, 1)], Field(max_length=1000)]


class Item(BaseModel):
    """가드레일 안의 검사 항목 하나"""

    model_config = ConfigDict(extra="forbid")

    id: int | None = None  # 새 항목이면 비운다
    name: Name
    built_in: BuiltIn | None = None
    method: Literal["shape", "word", "regex", "ai"]
    find_values: Values = []
    extra_examples: Values = []
    skip_values: Values = []
    action: Literal["block", "mask", "log"]
    message: text(100) = ""


class SavedItem(Item):
    id: int
    week: int  # 최근 7일 동안 이 항목이 걸린 요청


class NewGuardrail(BaseModel):
    model_config = ConfigDict(extra="forbid")

    name: Name
    items: Annotated[list[Item], Field(max_length=100)] = []


class Trial(BaseModel):
    model_config = ConfigDict(extra="forbid")

    text: text(2000, 1)
    items: Annotated[list[Item], Field(max_length=100)]


class TrialPart(BaseModel):
    text: str
    item: int | None  # 걸린 항목이 items의 몇 번째인지. 걸리지 않은 글이면 비어 있다


class TrialResult(BaseModel):
    result: Literal["block", "mask", "pass"]
    parts: list[TrialPart]  # 이어 붙이면 시험한 문장이 된다
    sent: str  # AI에 보낼 내용. 막으면 비어 있다
    message: str  # 막았을 때 직원에게 보일 안내


class ItemName(BaseModel):
    model_config = ConfigDict(extra="forbid")

    name: Name


class Suggestion(BaseModel):
    """AI가 추천한 판단 기준"""

    criteria: text(500, 8)
    exclude: text(300)
    message: text(100)


class GuardrailChange(NewGuardrail):
    version: int  # 읽었을 때의 값. 그사이 다른 사람이 저장했으면 거절한다
    reason: text(100, 1)

    @model_validator(mode="after")
    def check_ids(self):
        ids = [item.id for item in self.items if item.id is not None]
        if len(ids) != len(set(ids)):
            raise ValueError("같은 항목이 두 번 있습니다")
        return self


class Guardrail(BaseModel):
    id: int
    name: str
    version: int
    updated_at: datetime
    items: list[SavedItem]


class ChangeRecord(BaseModel):
    id: int
    guardrail_id: int
    guardrail: str
    summary: str
    reason: str | None
    employee_no: str | None  # 비어 있으면 관리자 토큰을 쓴 프로그램이다
    name: str
    created_at: datetime


def problem_of(item: Item) -> str:
    """항목의 문제. 없으면 빈 글. 콘솔 화면의 wrong과 같은 규칙이다."""
    for example in item.extra_examples:
        if problem := shape_problem(example):
            return problem
    if item.built_in:
        if item.name != BUILT_IN_NAMES[item.built_in]:
            return "기본 제공 항목은 이름 변경 불가"
        if item.method != "shape" or item.find_values:
            return "기본 제공 항목은 찾는 규칙 변경 불가"
        return ""
    if item.extra_examples:
        return "추가 번호 예시는 기본 제공 항목만 가능"
    if not item.find_values:
        return "찾을 내용 입력 필요"
    if item.method == "shape":
        return next(filter(None, map(shape_problem, item.find_values)), "")
    if item.method == "word":
        short = [word for word in item.find_values if len(word) < 2]
        return f"두 글자 이상 필요: {short[0]}" if short else ""
    if len(item.find_values) > 1:
        return "정규식과 판단 기준은 하나만 가능"
    if item.method == "regex":
        return regex_problem(item.find_values[0])
    if item.action == "mask":
        return "AI 판단은 가리기 불가"
    return "기준을 8자 이상 입력" if len(item.find_values[0]) < 8 else ""


def shape_problem(example: str) -> str:
    letters = re.sub(r"[^0-9A-Za-z]", "", example)
    if len(letters) < 4 or not re.search(r"[0-9]", letters):
        return f"숫자 포함 4자 이상 필요: {example}"
    return ""


def regex_problem(pattern: str) -> str:
    # 게이트웨이의 Go 정규식이 읽지 못하는 문법. 앞뒤 확인, 역참조, 조건, 1000번 넘는 반복 등이다
    if re.search(
        r"\(\?(?![:i]|P<)|\(\?i(?!\))|\\[1-9kZN]|[*+?}]\+|\{\d*,?\d{4,}", pattern
    ):
        return "앞뒤 확인 (?=), 역참조 \\1, 1000번 이상 반복은 사용 불가"
    if len(pattern) > 500:
        return "정규식은 500자까지"
    try:
        return "빈 글도 찾는 정규식" if re.compile(pattern).search("") else ""
    except (re.error, OverflowError, RecursionError):
        return "정규식 오류"


def check_items(items: list[Item]) -> None:
    seen = set()
    for item in items:
        problem = "같은 이름 있음" if item.name in seen else problem_of(item)
        if problem:
            raise HTTPException(400, f"{item.name}: {problem}")
        seen.add(item.name)


def read(conn: Connection, guardrail_id: int | None = None) -> list[Guardrail]:
    with conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            """
            SELECT kind, count(*) AS requests
            FROM request_logs, jsonb_object_keys(
                COALESCE(personal_info, '{}') || COALESCE(logged_info, '{}')
            ) AS kind
            WHERE created_at >= now() - interval '7 days'
              AND (personal_info IS NOT NULL OR logged_info IS NOT NULL)
            GROUP BY kind
            """
        )
        week = {row["kind"]: row["requests"] for row in cur}
        cur.execute(
            """
            SELECT id, guardrail_id, name, built_in, method, find_values,
                   extra_examples, skip_values, action, message
            FROM guardrail_items ORDER BY position, id
            """
        )
        items: dict[int, list[SavedItem]] = {}
        for row in cur:
            count = week.get(LOG_NAMES.get(row["built_in"], row["name"]), 0)
            items.setdefault(row.pop("guardrail_id"), []).append(
                SavedItem(**row, week=count)
            )
        cur.execute(
            """
            SELECT * FROM guardrails WHERE %(id)s::bigint IS NULL OR id = %(id)s
            ORDER BY id
            """,
            {"id": guardrail_id},
        )
        return [Guardrail(**row, items=items.get(row["id"], [])) for row in cur]


def summarize(before: Guardrail, name: str, items: list[Item]) -> str:
    """무엇이 바뀌었는지 항목 이름으로만 적는다. 바뀐 것이 없으면 빈 글이다."""
    old = {item.id: item for item in before.items}
    kept = {item.id for item in items}
    changes = ["이름"] if name != before.name else []
    changes += [f"{item.name} 추가" for item in items if item.id is None]
    changes += [f"{item.name} 빼기" for item in before.items if item.id not in kept]
    changes += [
        f"{item.name} 변경"
        for item in items
        if item.id in old
        and item.model_dump() != old[item.id].model_dump(exclude={"week"})
    ]
    order = [item.id for item in items if item.id is not None]
    if not changes and order != [item.id for item in before.items]:
        changes = ["항목 순서"]
    return ", ".join(changes)


def record(
    conn: Connection,
    request: Request,
    guardrail_id: int,
    guardrail: str,
    summary: str,
    reason: str | None = None,
) -> None:
    actor = request.state.actor
    conn.execute(
        """
        INSERT INTO guardrail_changes
            (guardrail_id, guardrail, summary, reason, employee_no, name)
        VALUES (%s, %s, %s, %s, %s, %s)
        """,
        (guardrail_id, guardrail, summary, reason, actor.employee_no, actor.name),
    )


def write_items(conn: Connection, guardrail_id: int, items: list[Item]) -> None:
    """남은 항목은 번호를 그대로 두고 고친다. 빠진 항목은 부르는 쪽에서 먼저 지운다."""
    for position, item in enumerate(items, start=1):
        row = item.model_dump() | {"guardrail_id": guardrail_id, "position": position}
        if item.id is None:
            conn.execute(
                """
                INSERT INTO guardrail_items
                    (guardrail_id, position, name, built_in, method, find_values,
                     extra_examples, skip_values, action, message)
                VALUES (%(guardrail_id)s, %(position)s, %(name)s, %(built_in)s,
                    %(method)s, %(find_values)s, %(extra_examples)s,
                    %(skip_values)s, %(action)s, %(message)s)
                """,
                row,
            )
        else:
            conn.execute(
                """
                UPDATE guardrail_items
                SET position = %(position)s, name = %(name)s,
                    built_in = %(built_in)s, method = %(method)s,
                    find_values = %(find_values)s,
                    extra_examples = %(extra_examples)s,
                    skip_values = %(skip_values)s, action = %(action)s,
                    message = %(message)s
                WHERE id = %(id)s AND guardrail_id = %(guardrail_id)s
                """,
                row,
            )


@router.get("", summary="가드레일 목록")
def list_guardrails() -> list[Guardrail]:
    with connect() as conn:
        return read(conn)


@router.get("/changes", summary="가드레일 변경 기록")
def list_changes(
    limit: Annotated[int, Query(ge=1, le=100)] = 100,
) -> list[ChangeRecord]:
    """누가 언제 왜 바꿨는지 최근 것부터 본다. 고치거나 지우는 기능은 없다."""
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            "SELECT * FROM guardrail_changes ORDER BY id DESC LIMIT %s", (limit,)
        )
        return [ChangeRecord(**row) for row in cur]


@router.post("", status_code=201, summary="가드레일 만들기")
def create_guardrail(body: NewGuardrail, request: Request) -> Guardrail:
    """만들면 바로 모든 팀의 질문을 이 항목으로 검사한다."""
    if any(item.id is not None for item in body.items):
        raise HTTPException(400, "새 가드레일의 항목에는 번호를 적지 않습니다")
    check_items(body.items)
    try:
        with connect() as conn:
            guardrail_id = conn.execute(
                "INSERT INTO guardrails (name) VALUES (%s) RETURNING id", (body.name,)
            ).fetchone()[0]
            write_items(conn, guardrail_id, body.items)
            record(conn, request, guardrail_id, body.name, "새로 만듦")
            return read(conn, guardrail_id)[0]
    except errors.UniqueViolation as error:
        raise HTTPException(409, "같은 이름 있음") from error


@router.post("/try", summary="문장 시험")
def try_text(body: Trial) -> TrialResult:
    """저장하지 않은 항목으로 문장 하나를 검사한다. 게이트웨이가 실제 질문과 같은 코드로 본다.

    문장은 어디에도 남기지 않는다. AI 판단 항목은 시험하지 않는다.
    """
    check_items(body.items)
    items = [item.model_dump(exclude={"id"}) for item in body.items]
    answer = ask_gateway(
        "/v1/guardrails/try", {"text": body.text, "items": items}, timeout=10
    )
    return TrialResult(**answer)


SUGGEST = """너는 회사의 AI 사용 규칙을 만드는 보안 담당자를 돕는다.
직원이 AI에 보내는 질문 중에서 막아야 할 것을 다른 AI가 가려낼 수 있도록 기준을 쓴다.
검사 항목의 이름을 받으면 아래 세 값을 담은 JSON 하나만 답한다. 다른 말은 쓰지 않는다.
{"criteria": "막을 질문을 설명하는 한 문장. 80자 안팎, '질문'으로 끝냄",
 "exclude": "비슷하지만 막지 않을 경우. 쉼표로 나눠 2~3개",
 "message": "막혔을 때 직원에게 보일 안내. 30자 안팎의 명사형"}
예) 이름이 "채용 결과"이면
{"criteria": "지원자의 합격 여부, 면접 점수, 평가 내용을 묻거나 적은 질문",
 "exclude": "채용 공고 작성, 면접 질문 만들기",
 "message": "채용 결과는 인사팀에 문의"}"""


@router.post("/suggest", summary="AI 판단 기준 추천")
def suggest(body: ItemName) -> Suggestion:
    """항목 이름만 AI에 보내 기준을 추천받는다. 저장하지 않으므로 화면에서 확인하고 쓴다."""
    answer = ask_gateway(
        "/v1/chat/completions",
        {
            "model": AI_ALIAS,
            "messages": [
                {"role": "system", "content": SUGGEST},
                {"role": "user", "content": f"검사 항목의 이름: {body.name}"},
            ],
            "prism": {"task": "가드레일 AI 추천"},
        },
        timeout=60,
    )
    try:
        content = answer["choices"][0]["message"]["content"]
        found = json.loads(content[content.index("{") : content.rindex("}") + 1])
        return Suggestion(**found)
    except (KeyError, IndexError, TypeError, AttributeError, ValueError) as error:
        raise HTTPException(502, "AI 추천을 읽지 못함. 다시 시도") from error


@router.put("/{guardrail_id}", summary="가드레일 저장")
def save_guardrail(
    guardrail_id: GuardrailId, body: GuardrailChange, request: Request
) -> Guardrail:
    """이름과 항목 전체를 보낸 내용으로 바꾸고 사유를 남긴다. 보내지 않은 항목은 지운다.

    다음 질문부터 바로 적용된다.
    """
    check_items(body.items)
    try:
        with connect() as conn:
            conn.execute(
                "SELECT 1 FROM guardrails WHERE id = %s FOR UPDATE", (guardrail_id,)
            )
            found = read(conn, guardrail_id)
            if not found:
                raise HTTPException(404, "가드레일 없음")
            before = found[0]
            if before.version != body.version:
                raise HTTPException(
                    409, "다른 관리자가 먼저 저장함. 새로고침 후 다시 수정 필요"
                )
            kept = [item.id for item in body.items if item.id is not None]
            if not set(kept) <= {item.id for item in before.items}:
                raise HTTPException(400, "이 가드레일에 없는 항목이 있습니다")
            summary = summarize(before, body.name, body.items)
            if not summary:
                raise HTTPException(400, "바뀐 내용 없음")
            conn.execute(
                "DELETE FROM guardrail_items WHERE guardrail_id = %s AND id <> ALL(%s)",
                (guardrail_id, kept),
            )
            write_items(conn, guardrail_id, body.items)
            conn.execute(
                """
                UPDATE guardrails
                SET name = %s, version = version + 1, updated_at = now() WHERE id = %s
                """,
                (body.name, guardrail_id),
            )
            record(conn, request, guardrail_id, body.name, summary, body.reason)
            saved = read(conn, guardrail_id)[0]
        return saved
    except errors.UniqueViolation as error:
        raise HTTPException(409, "같은 이름 있음") from error


@router.delete("/{guardrail_id}", status_code=204, summary="가드레일 지우기")
def delete_guardrail(guardrail_id: GuardrailId, request: Request) -> None:
    with connect() as conn:
        row = conn.execute(
            "DELETE FROM guardrails WHERE id = %s RETURNING name", (guardrail_id,)
        ).fetchone()
        if row is None:
            raise HTTPException(404, "가드레일 없음")
        record(conn, request, guardrail_id, row[0], "삭제")
