"""구글과 마이크로소프트 로그인에서 우리 회사 직원의 계정인지 가려낸다.

두 계정은 누구나 만들 수 있으므로 회사 로그인(SSO)보다 엄격하게 본다.
로그인 화면을 오가는 순서는 company_login.py가 함께 처리한다.
"""

import re
from typing import Literal, get_args

Social = Literal["google", "microsoft"]
SOCIALS: tuple[str, ...] = get_args(Social)

GOOGLE = "https://accounts.google.com"
# 회사마다 주소가 다르다. 여러 회사를 함께 받는 common 주소는 쓰지 않는다
MICROSOFT = "https://login.microsoftonline.com/{}/v2.0"
# 마이크로소프트 개인 계정이 모두 들어 있는 테넌트
PERSONAL_TENANT = "9188040d-6c67-4c5b-b112-36a304b66dad"

DOMAIN = re.compile(r"(?=.{4,253}$)([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}")
TENANT = re.compile(r"[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}")


def issuer_of(provider: str, company: str | None) -> str:
    return GOOGLE if provider == "google" else MICROSOFT.format(company)


def extra_query(provider: str, company: str | None, is_personal_allowed: bool) -> dict:
    """로그인 화면에 더 보낼 값. 여러 계정을 쓰는 사람이 회사 계정을 고르게 한다."""
    query = {"prompt": "select_account"}
    if provider == "google" and company and not is_personal_allowed:
        query["hd"] = company  # 고르기 쉽게 할 뿐이다. 막는 것은 read_person이 한다
    return query


def company_problem(
    provider: str, company: str | None, is_personal_allowed: bool
) -> str | None:
    """관리자가 적은 회사 값이 잘못된 까닭. 괜찮으면 None이다."""
    if provider == "microsoft":
        if is_personal_allowed:
            return "개인 Microsoft 계정은 사용 불가."
        if not company or not TENANT.fullmatch(company):
            return "테넌트 ID 형식 확인 필요."
        if company == PERSONAL_TENANT:
            return "개인 계정용 테넌트 ID는 사용 불가."
        return None
    if not company:
        return None if is_personal_allowed else "회사 도메인 입력 필요."
    if company in ("gmail.com", "googlemail.com"):
        return "gmail.com은 회사 도메인으로 사용 불가."
    return None if DOMAIN.fullmatch(company) else "회사 도메인 형식 확인 필요."


def read_person(settings: dict, claims: dict) -> dict | None:
    """우리 회사 계정이면 고유 번호(sub)와 이메일. 아니면 None이다.

    이메일은 처음 로그인할 때 직원을 찾는 데만 쓴다. 믿을 수 없는 이메일은 빼고 보낸다.
    """
    read = _read_google if settings["provider"] == "google" else _read_microsoft
    return read(settings, claims)


def _read_google(settings: dict, claims: dict) -> dict | None:
    email = _email(claims.get("email"))
    is_verified = claims.get("email_verified") in (True, "true")
    domain = claims.get("hd")  # 회사용 계정(Google Workspace)에만 있다
    if domain:
        if not settings["company"] or str(domain).lower() != settings["company"]:
            return None
    # 회사용도 Gmail도 아닌 구글 계정은 이메일 주인이 바뀌었을 수 있어 받지 않는다
    elif not (
        settings["is_personal_allowed"]
        and is_verified
        and email
        and email.endswith("@gmail.com")
    ):
        return None
    return {"sub": claims["sub"], "email": email if is_verified else None}


def _read_microsoft(settings: dict, claims: dict) -> dict | None:
    tenant = settings["company"]
    if claims.get("tid") != tenant:
        return None
    # 다른 회사에서 초대받은 손님. 그 회사 관리자가 이메일을 마음대로 적을 수 있다
    home = claims.get("idp")
    if (home and tenant not in str(home)) or claims.get("acct") in (1, "1"):
        return None
    # sub는 클라이언트 ID를 바꾸면 달라진다. oid는 회사 안에서 바뀌지 않는다
    if not isinstance(claims.get("oid"), str) or not claims["oid"]:
        return None
    email = _email(claims.get("email"))
    if "xms_edov" in claims and claims["xms_edov"] not in (True, "true", 1, "1"):
        email = None  # 회사가 가진 도메인의 이메일이 아니다
    # 메일함이 없는 직원은 email이 오지 않는다. 이때는 로그인할 때 쓰는 아이디로 찾는다
    return {
        "sub": claims["oid"],
        "email": email or _email(claims.get("preferred_username")),
    }


def _email(value: object) -> str | None:
    if not isinstance(value, str) or "@" not in value:
        return None
    return value.strip().lower()
