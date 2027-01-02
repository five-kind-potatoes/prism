import json
import re
from collections.abc import Sequence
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

from app import gateway
from app.auth import require_admin
from app.db import connect
from app.gateway import AI_ALIAS, ask_gateway, need_pii

router = APIRouter(
    prefix="/guardrails", dependencies=[Depends(require_admin)], tags=["가드레일"]
)

BuiltIn = Literal[
    "rrn",
    "passport",
    "license",
    "card",
    "account",
    "phone",
    "email",
    "password",
    "key",
    "name",
    "address",
    "confidential",
]
Category = Literal["고유식별정보", "금융정보", "연락처", "인증정보", "회사 정보"]
# 기본 제공 항목의 이름. 콘솔 화면의 READY와 같다
BUILT_IN_NAMES: dict[str, str] = {
    "rrn": "주민등록번호",
    "passport": "여권번호",
    "license": "운전면허번호",
    "card": "카드번호",
    "account": "계좌번호",
    "phone": "전화번호",
    "email": "이메일",
    "password": "비밀번호",
    "key": "비밀 키",
    "name": "이름",
    "address": "주소",
    "confidential": "기밀 질문",
}
# inference-api의 보안 모델이 찾는 항목
NEED_PII = ("name", "address", "confidential")
# request_logs.personal_info에는 게이트웨이가 정한 이름으로 남는다. 키만 이름이 다르다
LOG_NAMES = BUILT_IN_NAMES | {"key": "API 키"}

RowId = Annotated[int, Path(ge=1, lt=2**63)]
Action = Literal["block", "mask", "log"]
# 검사 항목에서 바꾼 기록에는 가드레일 이름 대신 이것을 적는다
LIBRARY = "검사 대상"
# 변경 기록에 적는 칸 이름. 찾는 값 자체는 적지 않는다
FIELD_NAMES = {
    "name": "이름",
    "category": "카테고리",
    "find_values": "찾는 규칙",
    "extra_examples": "추가할 번호 예시",
    "skip_values": "제외할 값",
    "system_prompt": "시스템 프롬프트",
}
MOVED = "다른 관리자가 먼저 저장함. 새로고침 후 다시 수정 필요"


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
Reason = Annotated[text(100, 1), Query()]
Values = Annotated[list[text(2000, 1)], Field(max_length=1000)]


MAX_MEMBERS = 200  # 가드레일 하나에 담는 항목


class Item(BaseModel):
    """검사 항목 하나. 여러 가드레일에 담을 수 있다"""

    model_config = ConfigDict(extra="forbid")

    name: Name
    category: Category = "회사 정보"  # 화면에서 묶어 보일 때만 쓴다
    built_in: BuiltIn | None = None
    method: Literal["shape", "word", "regex", "ai"]
    find_values: Values = []
    extra_examples: Values = []
    skip_values: Values = []
    # AI 판단에만 쓴다. 비어 있으면 콘솔 화면의 기본 프롬프트다
    system_prompt: text(4000) = ""


class SavedItem(Item):
    id: int
    version: int
    week: int  # 최근 7일 동안 이 항목이 걸린 요청
    is_off: bool  # 찾는 서버를 두지 않아 가드레일에 담아도 검사하지 않는다


class NewItem(Item):
    guardrail_id: int | None = None  # 만들면서 담을 가드레일. 처리는 막기로 시작한다


class NewItems(BaseModel):
    model_config = ConfigDict(extra="forbid")

    items: Annotated[list[NewItem], Field(min_length=1, max_length=100)]


class ItemChange(Item):
    version: int  # 읽었을 때의 값. 그사이 다른 사람이 저장했으면 거절한다
    reason: text(100, 1)


class Member(BaseModel):
    """가드레일에 담은 항목. 처리는 가드레일마다 정한다"""

    model_config = ConfigDict(extra="forbid")

    id: int
    action: Action


class NewGuardrail(BaseModel):
    model_config = ConfigDict(extra="forbid")

    name: Name
    items: Annotated[list[Member], Field(max_length=MAX_MEMBERS)] = []

    @model_validator(mode="after")
    def check_ids(self):
        ids = [item.id for item in self.items]
        if len(ids) != len(set(ids)):
            raise ValueError("같은 검사 대상이 두 번 있습니다")
        return self


class TrialItem(Item):
    action: Action


class Trial(BaseModel):
    model_config = ConfigDict(extra="forbid")

    text: text(2000, 1)
    items: Annotated[list[TrialItem], Field(max_length=200)]


class TrialPart(BaseModel):
    text: str
    item: int | None  # 걸린 항목이 items의 몇 번째인지. 걸리지 않은 글이면 비어 있다


class TrialResult(BaseModel):
    result: Literal["block", "mask", "pass"]
    parts: list[TrialPart]  # 이어 붙이면 시험한 문장이 된다
    sent: str  # AI에 보낼 내용. 막으면 비어 있다
    message: str  # 막았을 때 직원에게 보일 안내
    confidential: float | None = None  # 기밀 점수(0~1). 항목에 기밀 질문이 없으면 빈다


class Ask(BaseModel):
    """AI에 추천받을 칸. 관리자가 적은 찾을 내용은 받지 않는다"""

    model_config = ConfigDict(extra="forbid")

    name: Name
    part: Literal["find", "more", "skip", "sentence"]
    method: Literal["shape", "word", "regex", "ai"]


class Suggestion(BaseModel):
    """AI가 추천한 값. 묻지 않은 칸은 비어 있다"""

    find: Annotated[list[text(500, 1)], Field(max_length=20)] = []
    skip: Annotated[list[text(100, 1)], Field(max_length=10)] = []
    sentences: Annotated[list[text(200, 1)], Field(max_length=2)] = []


class GuardrailChange(NewGuardrail):
    version: int  # 읽었을 때의 값. 그사이 다른 사람이 저장했으면 거절한다
    reason: text(100, 1)


class Guardrail(BaseModel):
    id: int
    name: str
    version: int
    updated_at: datetime
    items: list[Member]


class ChangeRecord(BaseModel):
    id: int
    guardrail_id: int | None  # 검사 항목에서 바꾼 기록이면 비어 있다
    guardrail: str
    summary: str
    reason: str | None
    employee_no: str | None  # 비어 있으면 관리자 토큰을 쓴 프로그램이다
    name: str
    team: str | None  # 바꾼 사람이 지금 속한 부서
    created_at: datetime


def problem_of(item: Item) -> str:
    """항목의 문제. 없으면 빈 글. 콘솔 화면의 wrong과 같은 규칙이다."""
    for example in item.extra_examples:
        if problem := shape_problem(example):
            return problem
    if item.system_prompt and item.method != "ai":
        return "시스템 프롬프트는 AI 판단만 가능"
    if item.built_in:
        if item.name != BUILT_IN_NAMES[item.built_in]:
            return "기본 제공 대상은 이름 변경 불가"
        if item.method != "shape" or item.find_values:
            return "기본 제공 대상은 찾는 규칙 변경 불가"
        if item.built_in == "confidential" and (
            item.extra_examples or item.skip_values
        ):
            return "기밀 질문은 번호 예시와 제외할 값 사용 불가"
        return ""
    if item.extra_examples:
        return "추가 번호 예시는 기본 제공 대상만 가능"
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
    return "기준을 8자 이상 입력" if len(item.find_values[0]) < 8 else ""


def shape_problem(example: str) -> str:
    letters = re.sub(r"[^0-9A-Za-z]", "", example)
    if len(letters) < 4 or not re.search(r"[0-9]", letters):
        return f"숫자 포함 4자 이상 필요: {example}"
    return "번호 예시는 100자까지" if len(example) > 100 else ""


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


def check_items(items: Sequence[Item]) -> None:
    seen = set()
    for item in items:
        problem = "같은 이름 있음" if item.name in seen else problem_of(item)
        if problem:
            raise HTTPException(400, f"{item.name}: {problem}")
        seen.add(item.name)


def read_items(conn: Connection, ids: list[int] | None = None) -> list[SavedItem]:
    """ids를 비우면 모든 항목. 기본 제공 항목이 먼저 나온다."""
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
            SELECT id, version, name, category, built_in, method, find_values,
                   extra_examples, skip_values, system_prompt
            FROM guardrail_items WHERE %(ids)s::bigint[] IS NULL OR id = ANY(%(ids)s)
            ORDER BY array_position(%(order)s::text[], built_in), id
            """,
            {"ids": ids, "order": list(BUILT_IN_NAMES)},
        )
        return [
            SavedItem(
                **row,
                week=week.get(LOG_NAMES.get(row["built_in"], row["name"]), 0),
                is_off=row["built_in"] in NEED_PII and not gateway.PII_URL,
            )
            for row in cur
        ]


def read(conn: Connection, guardrail_id: int | None = None) -> list[Guardrail]:
    with conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            """
            SELECT g.*, COALESCE((
                SELECT jsonb_agg(
                    jsonb_build_object('id', item_id, 'action', action)
                    ORDER BY position, item_id)
                FROM guardrail_members WHERE guardrail_id = g.id
            ), '[]') AS items
            FROM guardrails g WHERE %(id)s::bigint IS NULL OR id = %(id)s ORDER BY id
            """,
            {"id": guardrail_id},
        )
        return [Guardrail(**row) for row in cur]


def summarize(conn: Connection, before: Guardrail, after: NewGuardrail) -> str:
    """무엇이 바뀌었는지 항목 이름으로만 적는다. 바뀐 것이 없으면 빈 글이다."""
    old = {item.id: item.action for item in before.items}
    new = {item.id: item.action for item in after.items}
    names = dict(
        conn.execute(
            "SELECT id, name FROM guardrail_items WHERE id = ANY(%s)",
            (list(old | new),),
        ).fetchall()
    )
    if not set(new) <= set(names):
        raise HTTPException(409, "지워진 검사 대상이 있음. 새로고침 후 다시 수정 필요")
    changes = ["이름"] if after.name != before.name else []
    changes += [f"{names[i]} 추가" for i in new if i not in old]
    changes += [f"{names[i]} 빼기" for i in old if i not in new]
    changes += [f"{names[i]} 변경" for i in new if i in old and old[i] != new[i]]
    if not changes and list(old) != list(new):
        changes = ["검사 대상 순서"]
    return ", ".join(changes)


def record(
    conn: Connection,
    request: Request,
    guardrail_id: int | None,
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


def write_members(conn: Connection, guardrail_id: int, members: list[Member]) -> None:
    old = {
        item_id
        for (item_id,) in conn.execute(
            "DELETE FROM guardrail_members WHERE guardrail_id = %s RETURNING item_id",
            (guardrail_id,),
        )
    }
    # 담는 동안 다른 관리자가 항목을 지우지 못하게 잠근다
    ids = [member.id for member in members]
    items = {
        item_id: (method, built_in)
        for item_id, method, built_in in conn.execute(
            "SELECT id, method, built_in FROM guardrail_items WHERE id = ANY(%s) FOR SHARE",
            (ids,),
        )
    }
    # 이미 담은 것은 보지 않는다. 서버가 꺼졌을 때 다른 항목은 고칠 수 있어야 한다
    if any(items[i][1] in NEED_PII for i in items.keys() - old):
        need_pii()
    for position, member in enumerate(members, start=1):
        if member.id not in items:
            raise HTTPException(
                409, "지워진 검사 대상이 있음. 새로고침 후 다시 수정 필요"
            )
        method, built_in = items[member.id]
        if method == "ai" and member.action == "mask":
            raise HTTPException(400, "AI 판단은 가리기 불가")
        if built_in == "confidential" and member.action != "log":
            raise HTTPException(400, "기밀 질문은 기록만 가능")
        conn.execute(
            "INSERT INTO guardrail_members VALUES (%s, %s, %s, %s)",
            (guardrail_id, member.id, position, member.action),
        )


@router.get("/items", summary="검사 항목")
def list_items() -> list[SavedItem]:
    """가드레일에 담지 않은 항목도 나온다. 담지 않은 항목은 검사하지 않는다."""
    with connect() as conn:
        return read_items(conn)


@router.post("/items", status_code=201, summary="항목 만들기")
def create_items(body: NewItems, request: Request) -> list[SavedItem]:
    """한 번에 여러 개를 만든다. 하나라도 틀리면 모두 만들지 않는다.

    지운 기본 제공 항목도 built_in을 적어 다시 넣는다.
    """
    check_items(body.items)
    try:
        with connect() as conn:
            ids = [
                conn.execute(
                    """
                    INSERT INTO guardrail_items
                        (name, category, built_in, method, find_values,
                         extra_examples, skip_values, system_prompt)
                    VALUES (%(name)s, %(category)s, %(built_in)s, %(method)s,
                        %(find_values)s, %(extra_examples)s, %(skip_values)s,
                        %(system_prompt)s)
                    RETURNING id
                    """,
                    item.model_dump(),
                ).fetchone()[0]
                for item in body.items
            ]
            summary = ", ".join(f"{item.name} 추가" for item in body.items)
            record(conn, request, None, LIBRARY, summary)
            put_new_items(conn, request, body.items, ids)
            return read_items(conn, ids)
    except errors.UniqueViolation as error:
        raise HTTPException(409, "같은 이름 있음") from error


def put_new_items(
    conn: Connection, request: Request, items: list[NewItem], ids: list[int]
) -> None:
    """새 항목을 고른 가드레일의 맨 뒤에 담는다."""
    if any(i.built_in in NEED_PII and i.guardrail_id is not None for i in items):
        need_pii()
    chosen: dict[int, list[tuple[int, str]]] = {}
    for item_id, item in zip(ids, items, strict=True):
        if item.guardrail_id is not None:
            chosen.setdefault(item.guardrail_id, []).append((item_id, item.name))
    for guardrail_id, added in sorted(chosen.items()):
        found = conn.execute(
            """
            UPDATE guardrails SET version = version + 1, updated_at = now()
            WHERE id = %s RETURNING name
            """,
            (guardrail_id,),
        ).fetchone()
        if not found:
            raise HTTPException(409, "지워진 가드레일. 새로고침 후 다시 선택 필요")
        count, last = conn.execute(
            """
            SELECT count(*), COALESCE(max(position), 0) FROM guardrail_members
            WHERE guardrail_id = %s
            """,
            (guardrail_id,),
        ).fetchone()
        if count + len(added) > MAX_MEMBERS:
            raise HTTPException(400, f"{found[0]}: 검사 대상은 {MAX_MEMBERS}종까지")
        for position, (item_id, _) in enumerate(added, start=last + 1):
            conn.execute(
                "INSERT INTO guardrail_members VALUES (%s, %s, %s, 'block')",
                (guardrail_id, item_id, position),
            )
        summary = ", ".join(f"{name} 추가" for _, name in added)
        record(conn, request, guardrail_id, found[0], summary)


@router.put("/items/{item_id}", summary="항목 고치기")
def save_item(item_id: RowId, body: ItemChange, request: Request) -> SavedItem:
    """이 항목을 담은 모든 가드레일에 다음 질문부터 바로 적용된다."""
    check_items([body])
    try:
        with connect() as conn:
            conn.execute(
                "SELECT 1 FROM guardrail_items WHERE id = %s FOR UPDATE", (item_id,)
            )
            found = read_items(conn, [item_id])
            if not found:
                raise HTTPException(404, "검사 대상 없음")
            before = found[0]
            if before.version != body.version:
                raise HTTPException(409, MOVED)
            if (before.built_in, before.method) != (body.built_in, body.method):
                raise HTTPException(400, "찾는 방법은 변경 불가")
            after = body.model_dump(exclude={"version", "reason"})
            old = before.model_dump()
            changed = [
                name for key, name in FIELD_NAMES.items() if after[key] != old[key]
            ]
            if not changed:
                raise HTTPException(400, "바뀐 내용 없음")
            if body.name != before.name:
                changed[0] = f"이름({body.name})"
            conn.execute(
                """
                UPDATE guardrail_items
                SET name = %(name)s, category = %(category)s,
                    find_values = %(find_values)s,
                    extra_examples = %(extra_examples)s,
                    skip_values = %(skip_values)s,
                    system_prompt = %(system_prompt)s,
                    version = version + 1, updated_at = now()
                WHERE id = %(id)s
                """,
                after | {"id": item_id},
            )
            summary = f"{before.name} 변경: {', '.join(changed)}"
            record(conn, request, None, LIBRARY, summary, body.reason)
            return read_items(conn, [item_id])[0]
    except errors.UniqueViolation as error:
        raise HTTPException(409, "같은 이름 있음") from error


@router.delete("/items", status_code=204, summary="항목 지우기")
def delete_items(
    ids: Annotated[list[RowId], Query(alias="id", min_length=1, max_length=200)],
    reason: Reason,
    request: Request,
) -> None:
    """여러 개를 한 번에 지운다. 하나라도 없으면 모두 지우지 않는다.

    담은 가드레일에서도 빠지고, 다음 질문부터 바로 검사하지 않는다.
    """
    try:
        with connect() as conn:
            # 가드레일을 저장하는 쪽과 같은 순서(가드레일, 항목)로 잠근다
            users = conn.execute(
                """
                UPDATE guardrails SET version = version + 1, updated_at = now()
                WHERE id IN (
                    SELECT id FROM guardrails WHERE id IN (
                        SELECT guardrail_id FROM guardrail_members
                        WHERE item_id = ANY(%s)
                    ) ORDER BY id FOR UPDATE
                )
                RETURNING id, name
                """,
                (ids,),
            ).fetchall()
            members = conn.execute(
                """
                DELETE FROM guardrail_members
                WHERE item_id = ANY(%s) AND guardrail_id = ANY(%s)
                RETURNING guardrail_id, item_id
                """,
                (ids, [user_id for user_id, _ in users]),
            ).fetchall()
            names = dict(
                conn.execute(
                    "DELETE FROM guardrail_items WHERE id = ANY(%s) RETURNING id, name",
                    (ids,),
                ).fetchall()
            )
            if set(names) != set(ids):
                raise HTTPException(
                    404, "이미 지워진 검사 대상이 있음. 새로고침 후 다시 선택 필요"
                )
            for user_id, user in sorted(users):
                gone = [names[item] for owner, item in members if owner == user_id]
                summary = ", ".join(f"{name} 빼기" for name in sorted(gone))
                record(conn, request, user_id, user, summary, reason)
            summary = ", ".join(f"{name} 삭제" for name in sorted(names.values()))
            record(conn, request, None, LIBRARY, summary, reason)
    except errors.ForeignKeyViolation as error:
        # 지우는 사이에 다른 관리자가 가드레일에 담았다
        raise HTTPException(409, MOVED) from error


@router.get("", summary="가드레일 목록")
def list_guardrails() -> list[Guardrail]:
    with connect() as conn:
        return read(conn)


@router.get("/changes", summary="가드레일 변경 기록")
def list_changes(
    limit: Annotated[int, Query(ge=1, le=1000)] = 100,
    before: Annotated[int, Query(ge=1, lt=2**63)] = 2**63 - 1,
) -> list[ChangeRecord]:
    """누가 언제 왜 바꿨는지 최근 것부터 본다. 고치거나 지우는 기능은 없다.

    더 오래된 것은 받은 마지막 id를 before에 넣어 이어서 받는다.
    """
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            """
            SELECT c.*, t.name AS team
            FROM guardrail_changes c
            LEFT JOIN login_accounts a ON a.employee_no = c.employee_no
            LEFT JOIN teams t ON t.id = a.team_id
            WHERE c.id < %s ORDER BY c.id DESC LIMIT %s
            """,
            (before, limit),
        )
        return [ChangeRecord(**row) for row in cur]


@router.post("", status_code=201, summary="가드레일 만들기")
def create_guardrail(body: NewGuardrail, request: Request) -> Guardrail:
    """가드레일을 모두 쓰는 정책에는 바로 적용된다. 골라 쓰는 정책에는 담아야 적용된다."""
    try:
        with connect() as conn:
            guardrail_id = conn.execute(
                "INSERT INTO guardrails (name) VALUES (%s) RETURNING id", (body.name,)
            ).fetchone()[0]
            write_members(conn, guardrail_id, body.items)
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
    items = [item.model_dump() for item in body.items]
    answer = ask_gateway(
        "/v1/guardrails/try", {"text": body.text, "items": items}, timeout=10
    )
    return TrialResult(**answer)


SUGGEST = """너는 회사의 AI 사용 규칙을 만드는 보안 담당자를 돕는다.
직원이 AI에 보내는 질문에서 찾아야 할 것을 정하는 중이다.
검사 항목의 이름을 받으면 아래 모양의 JSON 하나만 답한다. 다른 말은 쓰지 않는다.
"""
# 관리자가 적은 단어나 번호는 AI에 보내지 않는다. 이미 막고 있는 단어면 게이트웨이가 이 요청도 막기 때문이다.
# AI는 {값}이라고만 적고, 화면이 그 자리에 관리자가 적은 값을 넣는다
PROMPTS = {
    "find-shape": """{"find": ["번호 예시 1~2개. 회사에서 흔히 쓰는 모양이고 숫자가 4자 이상"],
 "skip": []}
예) 이름이 "사번"이면 {"find": ["EMP-12345"], "skip": []}""",
    "find-word": """{"find": ["질문에 그대로 나올 만한 단어 5~8개. 두 글자 이상"],
 "skip": ["그 단어가 들어 있지만 찾지 않을 말 1~2개"]}
예) 이름이 "인수합병"이면
{"find": ["인수합병", "M&A", "지분 인수", "실사 자료", "매각 협상"],
 "skip": ["인수합병 뜻"]}""",
    "find-regex": """{"find": ["찾을 글에 맞는 정규식 하나. 앞뒤 확인과 역참조는 쓰지 않음"],
 "skip": []}
예) 이름이 "프로젝트 코드"이면 {"find": ["PRJ-[0-9]{4}"], "skip": []}""",
    "find-ai": """{"find": ["막을 질문을 설명하는 한 문장. 80자 안팎, '질문'으로 끝냄"],
 "skip": ["비슷하지만 막지 않을 경우 2~3개"]}
예) 이름이 "채용 결과"이면
{"find": ["지원자의 합격 여부, 면접 점수, 평가 내용을 묻거나 적은 질문"],
 "skip": ["채용 공고 작성", "면접 질문 만들기"]}""",
    "more": """{"find": ["그 이름으로 부르지만 모양이 흔하지 않은 번호 예시 1~2개. 숫자가 4자 이상"]}
예) 이름이 "전화번호"이면 {"find": ["1588-1234"]}""",
    "skip-ai": """{"skip": ["비슷하지만 막지 않을 경우 2~3개"]}
예) 이름이 "채용 결과"이면 {"skip": ["채용 공고 작성", "면접 질문 만들기"]}""",
    "skip": """{"skip": ["찾은 값이 들어 있어도 그냥 둘 짧은 말 2~3개. 값 자리에는 {값}이라고 적음"]}
예) 이름이 "거래처"이면 {"skip": ["{값} 홈페이지", "{값} 채용 공고"]}""",
    "sentence": """{"sentences": ["직원이 AI에 보낼 만한 질문 한 문장. 값 자리에는 {값}이라고 적음",
 "같은 주제지만 값이 없어 찾지 않아야 할 질문 한 문장"]}
{값} 뒤에는 조사를 붙이지 않고 한 칸 띄운다.
예) 이름이 "거래처"이면
{"sentences": ["{값} 담당자에게 보낼 견적 메일을 써줘", "거래처에 보낼 새해 인사말을 써줘"]}""",
}


def problem_of_suggestion(body: Ask, found: Suggestion) -> bool:
    # {값}은 화면이 채울 수 있는 칸에만 적을 수 있다
    plain = found.find + (
        found.skip if body.part == "find" or body.method == "ai" else []
    )
    if any("{값}" in value for value in plain):
        return True
    if body.part == "find":
        item = Item(name=body.name, method=body.method, find_values=found.find)
        return bool(problem_of(item))
    if body.part == "more":
        return not found.find or any(map(shape_problem, found.find))
    if body.part == "skip":
        return not found.skip
    marks = ["{값}" in sentence for sentence in found.sentences]
    return marks != [True, False]


@router.post("/suggest", summary="검사 대상 AI 추천")
def suggest(body: Ask) -> Suggestion:
    """항목 이름만 AI에 보내 추천받는다. 저장하지 않으므로 화면에서 확인하고 쓴다."""
    kind = f"{body.part}-{body.method}"
    try:
        answer = ask_gateway(
            "/v1/chat/completions",
            {
                "model": AI_ALIAS,
                "messages": [
                    {
                        "role": "system",
                        "content": SUGGEST + (PROMPTS.get(kind) or PROMPTS[body.part]),
                    },
                    {"role": "user", "content": f"검사 항목의 이름: {body.name}"},
                ],
                "prism": {"task": "가드레일 AI 추천"},
            },
            timeout=60,
        )
    except HTTPException as error:
        if error.status_code != 502:
            raise
        # 다른 AI로 대신 보내지 않고 알린다
        raise HTTPException(
            502,
            "사내 LLM이 꺼져 있거나 연결되지 않음. 직접 입력하거나 나중에 다시 시도",
        ) from error
    try:
        content = answer["choices"][0]["message"]["content"]
        found = json.loads(content[content.index("{") : content.rindex("}") + 1])
        suggestion = Suggestion(**found)
    except (KeyError, IndexError, TypeError, AttributeError, ValueError) as error:
        raise HTTPException(502, "AI 추천을 읽지 못함. 다시 시도") from error
    if problem_of_suggestion(body, suggestion):
        raise HTTPException(502, "AI 추천을 읽지 못함. 다시 시도")
    return suggestion


@router.put("/{guardrail_id}", summary="가드레일 저장")
def save_guardrail(
    guardrail_id: RowId, body: GuardrailChange, request: Request
) -> Guardrail:
    """이름과 담은 항목 전체를 보낸 내용으로 바꾸고 사유를 남긴다. 보내지 않은 항목은 뺀다.

    다음 질문부터 바로 적용된다.
    """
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
                raise HTTPException(409, MOVED)
            summary = summarize(conn, before, body)
            if not summary:
                raise HTTPException(400, "바뀐 내용 없음")
            write_members(conn, guardrail_id, body.items)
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
def delete_guardrail(guardrail_id: RowId, reason: Reason, request: Request) -> None:
    """담았던 항목은 지우지 않는다. 정책이 쓰는 가드레일은 지우지 않는다."""
    with connect() as conn:
        # 지우는 동안 다른 관리자가 정책에 담지 못하게 잠근다
        conn.execute(
            "SELECT 1 FROM guardrails WHERE id = %s FOR UPDATE", (guardrail_id,)
        )
        users = conn.execute(
            """
            SELECT p.name FROM policies p
            WHERE id IN (SELECT policy_id FROM policy_guardrails WHERE guardrail_id = %s)
            ORDER BY p.id
            """,
            (guardrail_id,),
        ).fetchall()
        if users:
            names = ", ".join(name for (name,) in users[:3])
            raise HTTPException(409, f"정책에서 사용 중: {names}")
        row = conn.execute(
            "DELETE FROM guardrails WHERE id = %s RETURNING name", (guardrail_id,)
        ).fetchone()
        if row is None:
            raise HTTPException(404, "가드레일 없음")
        record(conn, request, guardrail_id, row[0], "삭제", reason)
