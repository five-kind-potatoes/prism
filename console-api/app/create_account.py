"""서버에서 계정을 만든다. 콘솔에 로그인할 전체 관리자가 아직 없을 때 쓴다.

실행: python -m app.create_account 사번 이름 [--admin]
"""

import argparse
import sys

from psycopg import errors
from pydantic import ValidationError

from app.accounts import NewAccount, insert_account


def main() -> None:
    parser = argparse.ArgumentParser(description="로그인 계정을 만든다")
    parser.add_argument("employee_no", help="사번")
    parser.add_argument("name", help="이름")
    parser.add_argument(
        "--admin",
        action="store_true",
        help="전체 관리자. 직원에게 콘솔 권한을 나눠 준다",
    )
    args = parser.parse_args()
    try:
        new = NewAccount(
            employee_no=args.employee_no,
            name=args.name,
            role="admin" if args.admin else "employee",
        )
        account = insert_account(new)
    except ValidationError:
        sys.exit("사번은 영문자, 숫자, 점, 밑줄, 붙임표로 50자까지 쓸 수 있습니다")
    except errors.UniqueViolation:
        sys.exit("같은 사번의 계정이 이미 있습니다")
    print(f"사번: {account.employee_no}")
    if account.password:
        print(f"비밀번호: {account.password}  (다시 볼 수 없습니다)")
    else:
        print("비밀번호가 없습니다. 회사 계정으로 로그인하세요")


if __name__ == "__main__":
    main()
