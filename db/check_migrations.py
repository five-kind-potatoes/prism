"""PR에 추가한 DB 테이블 변경 중에서 배포할 때 위험한 것을 경고한다. PR을 막지는 않는다.

배포는 테이블을 먼저 바꾸고 서버를 1대씩 교체하므로, 그동안 이전 코드가 바뀐 테이블을 함께 쓴다. 롤백할 때도 같다.
    python3 db/check_migrations.py          CI에서 (PR을 합칠 브랜치와 비교)
    python3 db/check_migrations.py dev      노트북에서 (origin/dev와 비교, 커밋한 것만)
"""

import os
import re
import subprocess
import sys

RULES = [
    (r"\bDROP\s+TABLE\b", "테이블을 지우면 이전 코드가 오류를 낸다. 이 테이블을 쓰지 않는 코드를 먼저 배포하고, 다음 배포에서 지운다"),
    (r"\bDROP\s+COLUMN\b", "컬럼을 지우면 이전 코드가 오류를 낸다. 이 컬럼을 쓰지 않는 코드를 먼저 배포하고, 다음 배포에서 지운다"),
    (r"\bRENAME\b(?!\s+CONSTRAINT)", "이름을 바꾸면 이전 코드가 오류를 낸다. 새 이름으로 추가하고, 이전 것은 다음 배포에서 지운다"),
    (r"\bALTER\s+(?:COLUMN\s+)?\S+\s+(?:SET\s+DATA\s+)?TYPE\b", "타입을 바꾸면 이전 코드가 오류를 내거나 테이블이 잠길 수 있다. 새 컬럼을 추가하는 방법을 검토한다"),
    (r"\bSET\s+NOT\s+NULL\b", "이전 코드가 이 컬럼에 값을 넣지 않으면 저장에 실패한다. 값을 넣는 코드를 먼저 배포한다"),
    (r"\bADD\s+(?!CONSTRAINT\b)(?=.*\bNOT\s+NULL\b)(?!.*\b(?:DEFAULT|GENERATED)\b)", "기본값 없는 NOT NULL 컬럼을 추가하면 이전 코드의 저장이 실패한다. DEFAULT를 넣는다"),
]


def blank(match):
    """줄 번호가 바뀌지 않게 줄바꿈만 남긴다."""
    return re.sub(r"[^\n]", " ", match.group())


def clauses(sql):
    """SQL을 문장으로, 문장을 괄호 밖의 쉼표로 나눈다."""
    start = depth = 0
    for i, char in enumerate(sql + ";"):
        depth += (char == "(") - (char == ")")
        if char == ";" or (char == "," and depth == 0):
            yield start, sql[start:i]
            start = i + 1
        if char == ";":
            depth = 0


def check(text):
    """(줄 번호, 경고)를 돌려준다. 되돌리기용인 goose Down 아래는 보지 않는다."""
    up = re.split(r"(?m)^--\s*\+goose\s+Down\b", text)[0]
    up = re.sub(r"--[^\n]*|/\*.*?\*/|'(?:[^']|'')*'", blank, up, flags=re.S)
    for start, clause in clauses(up):
        for pattern, message in RULES:
            if found := re.search(pattern, clause, re.I | re.S):
                yield up.count("\n", 0, start + found.start()) + 1, message


def git(*args):
    return subprocess.run(["git", "-c", "core.quotepath=off", *args], check=True, capture_output=True, text=True).stdout


def main():
    base = sys.argv[1] if len(sys.argv) > 1 else os.environ["GITHUB_BASE_REF"]
    # CI는 최신 커밋만 받으므로 비교할 브랜치도 받는다
    depth = ["--depth=1"] if "CI" in os.environ else []
    git("fetch", "--quiet", *depth, "origin", base)
    changed = git("diff", "--name-status", "--no-renames", "--diff-filter=AM", "FETCH_HEAD", "HEAD", "--", "db/migrations")

    count = 0
    for line in changed.splitlines():
        status, path = line.split("\t")
        warnings = list(check(git("show", f"HEAD:{path}")))
        if status == "M":
            warnings.insert(0, (1, "이미 실행한 변경 파일은 고쳐도 다시 실행되지 않는다. 새 파일을 추가한다"))
        for number, message in warnings:
            count += 1
            print(f"::warning file={path},line={number},title=위험한 DB 변경::{message}")
    print(f"확인한 파일 {len(changed.splitlines())}개, 경고 {count}개")


if __name__ == "__main__":
    main()
