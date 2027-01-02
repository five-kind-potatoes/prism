"""기록과 통계를 파일로 받거나 인쇄한 사실과 그 사유를 작업 기록에 남긴다.

파일은 브라우저가 화면에 받은 값으로 만든다. 화면은 만들기 전에 이 주소를 부르고,
기록하지 못하면 파일도 주지 않는다.
"""

from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field, StringConstraints

from app.auth import require_admin

router = APIRouter(
    prefix="/exports", dependencies=[Depends(require_admin)], tags=["내보내기"]
)

# 한 번에 파일로 받을 수 있는 가장 많은 줄. 콘솔 화면의 exportFile.ts와 같아야 한다
MAX_ROWS = 10_000

# 화면마다 필요한 권한. 그 화면을 볼 수 있는 사람만 내보낸다
Page = Literal[
    "작업 기록",
    "AI 사용 기록",
    "탐지 내역",
    "라우팅 기록",
    "MCP 호출 기록",
    "에이전트 작업 기록",
    "예산 신청",
    "보안 예외",
    "통계총괄",
    "보안통계",
]
PAGES: dict[Page, str] = {
    "작업 기록": "security_record.view",
    "AI 사용 기록": "record.view",
    "탐지 내역": "security_record.view",
    "라우팅 기록": "record.view",
    "MCP 호출 기록": "record.view",
    "에이전트 작업 기록": "record.view",
    "예산 신청": "budget.view",
    "보안 예외": "security_record.view",
    "통계총괄": "stats.view",
    "보안통계": "security_record.view",
}


class Export(BaseModel):
    page: Page
    reason: Annotated[
        str, StringConstraints(strip_whitespace=True, min_length=1, max_length=500)
    ]
    file: Literal["hwpx", "xlsx", "pdf", "docx", "csv", "print"]
    count: Annotated[int | None, Field(ge=0, le=MAX_ROWS)] = None  # 통계면 비운다
    is_masked: bool | None = None  # 이름과 사번을 가렸는지. 둘 다 없는 통계면 비운다
    conditions: Annotated[str, Field(max_length=1000)] = ""  # 예: 기간 2027.01.01~


@router.post("", status_code=204, summary="기록 내보내기")
def record_export(export: Export, request: Request) -> None:
    """작업 기록은 require_admin이 남긴다. 여기서는 그 화면을 볼 수 있는지만 확인한다."""
    actor = request.state.actor
    if actor.role != "admin" and PAGES[export.page] not in actor.permissions:
        raise HTTPException(403, "이 화면을 내보낼 권한이 없습니다")
