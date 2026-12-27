"""한도 API가 쓰는 로그인의 임시 버전.

진짜 로그인이 dev에 들어오면 이 파일의 함수만 바꾼다.
"""

import os
from dataclasses import dataclass
from typing import Annotated

import psycopg
from fastapi import Header


@dataclass(frozen=True)
class CurrentUser:
    id: int
    organization_id: int
    role: str  # admin(AX 관리자), team_lead(팀장), member(직원)


def current_user_id(x_user_id: Annotated[int | None, Header(description="임시 로그인. 사용자 번호")] = None) -> int | None:
    """임시 로그인. 요청 헤더에 적힌 번호를 그대로 믿는다.

    누구나 관리자인 척할 수 있으므로 FAKE_LOGIN=1인 곳(내 컴퓨터, CI)에서만 켜진다.
    """
    return x_user_id if os.environ.get("FAKE_LOGIN") == "1" else None


def find_user(conn: psycopg.Connection, user_id: int) -> CurrentUser | None:
    row = conn.execute("SELECT id, organization_id, role FROM users WHERE id = %s", [user_id]).fetchone()
    return CurrentUser(**row) if row else None

