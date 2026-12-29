import hmac
import os
from typing import Annotated

from fastapi import Depends, HTTPException
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer

# 값이 없으면 서버를 켜지 않는다. 관리자 인증 없이 열리는 일을 막기 위해서다
ADMIN_TOKEN = os.environ.get("ADMIN_TOKEN", "")
if not ADMIN_TOKEN:
    raise RuntimeError("ADMIN_TOKEN 환경 변수가 필요합니다")

bearer = HTTPBearer(auto_error=False, description="관리자 토큰")


def require_admin(
    credentials: Annotated[HTTPAuthorizationCredentials | None, Depends(bearer)],
) -> None:
    """관리자 토큰이 있는 요청만 통과시킨다."""
    token = credentials.credentials if credentials else ""
    # ==로 비교하면 걸린 시간으로 토큰을 추측할 수 있어 compare_digest를 쓴다
    if not hmac.compare_digest(token.encode(), ADMIN_TOKEN.encode()):
        raise HTTPException(
            status_code=401,
            detail="관리자 토큰이 올바르지 않습니다",
            headers={"WWW-Authenticate": "Bearer"},
        )
