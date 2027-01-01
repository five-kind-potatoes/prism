"""회사 로그인 서버와 OIDC로 주고받는다. 서명은 PyJWT가 검사한다.

순서: find_server → login_url로 보냄 → 돌아온 code를 fetch_identity로 바꿈
"""

import base64
import hashlib
import hmac
import os
from urllib.parse import quote, urlencode, urlsplit

import httpx2
import jwt

# http 주소는 중간에서 바꿔칠 수 있다. 노트북의 연습용 회사 로그인에만 허용한다
IS_HTTP_ALLOWED = os.environ.get("COMPANY_LOGIN_ALLOW_HTTP") == "true"
# 회사의 공개 키로 확인하는 방식만 받는다. none이나 HS256을 받으면 가짜 토큰이 통과할 수 있다
ALGORITHMS = ["RS256", "RS384", "RS512", "PS256", "ES256", "ES384", "EdDSA"]


class CompanyLoginError(Exception):
    """회사 로그인 서버와 이야기하지 못했거나, 받은 값을 믿을 수 없다."""

    code = "failed"  # 연결 시험을 하는 관리자에게 보일 까닭


class CompanyRefused(CompanyLoginError):
    """연결은 됐지만 회사가 거절했다. 대개 클라이언트 ID나 비밀 값이 틀렸다."""

    code = "refused"


def is_url_allowed(url: object) -> bool:
    if not isinstance(url, str):
        return False
    try:
        parts = urlsplit(url)
    except ValueError:
        return False
    schemes = ("https", "http") if IS_HTTP_ALLOWED else ("https",)
    return parts.scheme in schemes and bool(parts.hostname) and not parts.username


def _call(method: str, url: object, **options) -> dict:
    if not is_url_allowed(url):
        raise CompanyLoginError("로그인 서버가 https가 아닌 주소 전달.")
    try:
        # 비밀 값이 다른 곳으로 가지 않게, 다른 주소로 넘기는 응답은 따라가지 않는다
        response = httpx2.request(
            method, url, timeout=5, follow_redirects=False, **options
        )
        data = response.json()
    except (httpx2.HTTPError, httpx2.InvalidURL, ValueError) as error:
        raise CompanyLoginError("로그인 서버 응답 확인 실패.") from error
    if response.status_code != 200 or not isinstance(data, dict):
        # 표준 오류 이름만 남긴다. 설명에는 무엇이 들어 있을지 모른다
        name = data.get("error") if isinstance(data, dict) else None
        raise CompanyRefused(
            f"회사 로그인 서버가 거절했습니다 ({name or response.status_code})"
        )
    return data


def find_server(issuer: str) -> dict:
    """회사 로그인 서버가 공개한 주소들을 읽는다."""
    found = _call("GET", issuer.rstrip("/") + "/.well-known/openid-configuration")
    if str(found.get("issuer", "")).rstrip("/") != issuer.rstrip("/"):
        raise CompanyLoginError("입력한 주소와 로그인 서버 주소 불일치.")
    for name in ("authorization_endpoint", "token_endpoint", "jwks_uri"):
        if not is_url_allowed(found.get(name)):
            raise CompanyLoginError("로그인 서버 주소 목록 오류.")
    return found


def login_url(
    server: dict,
    client_id: str,
    back_to: str,
    state: str,
    nonce: str,
    verifier: str,
    extra: dict[str, str],
) -> str:
    """직원의 브라우저를 보낼 회사 로그인 화면의 주소"""
    digest = hashlib.sha256(verifier.encode()).digest()
    query = {
        "response_type": "code",
        "client_id": client_id,
        "redirect_uri": back_to,
        "scope": "openid email profile",
        "state": state,
        "nonce": nonce,
        "code_challenge": base64.urlsafe_b64encode(digest).rstrip(b"=").decode(),
        "code_challenge_method": "S256",
        **extra,
    }
    url = server["authorization_endpoint"]
    return f"{url}{'&' if '?' in url else '?'}{urlencode(query)}"


def fetch_identity(
    server: dict,
    client_id: str,
    secret: str | None,
    back_to: str,
    code: str,
    nonce: str,
    verifier: str,
    asks_more: bool = True,
) -> dict:
    """돌아온 code를 직원 정보로 바꾼다. 정말 회사가 보낸 것인지 여기서 검사한다.

    asks_more를 끄면 서명된 토큰에 있는 값만 쓴다.
    """
    form = {
        "grant_type": "authorization_code",
        "code": code,
        "redirect_uri": back_to,
        "code_verifier": verifier,
    }
    headers = {"Accept": "application/json"}
    ways = server.get("token_endpoint_auth_methods_supported") or []
    if secret and "client_secret_post" not in ways:
        pair = f"{quote(client_id, safe='')}:{quote(secret, safe='')}"
        headers["Authorization"] = f"Basic {base64.b64encode(pair.encode()).decode()}"
    else:
        form["client_id"] = client_id
        if secret:
            form["client_secret"] = secret
    tokens = _call("POST", server["token_endpoint"], data=form, headers=headers)
    claims = read_id_token(server, client_id, tokens.get("id_token"), nonce)
    # 이메일이나 사번을 따로 물어봐야 알려 주는 회사도 있다
    if asks_more and server.get("userinfo_endpoint") and tokens.get("access_token"):
        more = _call(
            "GET",
            server["userinfo_endpoint"],
            headers={"Authorization": f"Bearer {tokens['access_token']}"},
        )
        if more.get("sub") == claims["sub"]:
            claims = more | claims
    return claims


def read_id_token(server: dict, client_id: str, token: object, nonce: str) -> dict:
    keys = _call("GET", server["jwks_uri"])
    try:
        kid = jwt.get_unverified_header(token).get("kid")
        usable = [
            key
            for key in jwt.PyJWKSet.from_dict(keys).keys
            if key.public_key_use in (None, "sig") and kid in (None, key.key_id)
        ]
        if len(usable) != 1:
            raise CompanyLoginError("로그인 서버 서명 키 없음.")
        claims = jwt.decode(
            token,
            usable[0],
            algorithms=ALGORITHMS,
            audience=client_id,
            issuer=server["issuer"],
            leeway=60,
            options={"require": ["exp", "iat", "iss", "aud", "sub"]},
        )
    except (jwt.PyJWTError, TypeError, ValueError, AttributeError) as error:
        raise CompanyLoginError("로그인 정보 검증 실패.") from error
    # nonce가 다르면 다른 로그인에서 쓴 토큰을 다시 보낸 것이다
    is_ours = claims.get("azp", client_id) == client_id and hmac.compare_digest(
        str(claims.get("nonce", "")).encode(), nonce.encode()
    )
    if not is_ours or not claims["sub"]:
        raise CompanyLoginError("로그인 요청 정보 불일치.")
    return claims
