#!/bin/bash
# EC2 한 대에 Prism을 배포한다. compose.aws.yml과 같은 폴더에 두고 root로 실행한다
#   sudo bash deploy.sh 버전 --migrate   DB 테이블을 바꾼 뒤 배포 (서버 중 한 대에서만)
#   sudo bash deploy.sh 버전             배포만. 이전 버전을 적으면 롤백이 된다
set -euo pipefail
cd "$(dirname "$0")"

export TAG="${1:?사용법: sudo bash deploy.sh 버전 [--migrate]}"
export AWS_DEFAULT_REGION=ap-northeast-2

# 비밀 값은 파일에 쓰지 않고 Parameter Store에서 읽어 환경 변수로만 넘긴다
param() { aws ssm get-parameter --with-decryption --name "/prism/$1" --query Parameter.Value --output text; }
DATABASE_URL=$(param DATABASE_URL)
REDIS_URL=$(param REDIS_URL)
PROVIDER_KEY_SECRET=$(param PROVIDER_KEY_SECRET)
ADMIN_TOKEN=$(param ADMIN_TOKEN)
# 사내 LLM 주소는 없어도 된다. 값이 없을 때만 비워 두고, 조회에 실패한 것이면 다른 값처럼 배포를 멈춘다
error=$(mktemp)
if ! LOCAL_LLM_URL=$(param LOCAL_LLM_URL 2>"$error"); then
  cat "$error" >&2
  grep -q ParameterNotFound "$error" || exit 1
  LOCAL_LLM_URL=""
  echo "== /prism/LOCAL_LLM_URL이 없어 사내 LLM 없이 배포합니다"
fi
export DATABASE_URL REDIS_URL PROVIDER_KEY_SECRET ADMIN_TOKEN LOCAL_LLM_URL

REGISTRY="$(aws sts get-caller-identity --query Account --output text).dkr.ecr.$AWS_DEFAULT_REGION.amazonaws.com"
export REGISTRY
aws ecr get-login-password | docker login --username AWS --password-stdin "$REGISTRY"

compose() { docker compose --project-name prism --file compose.aws.yml "$@"; }

if [[ "${2:-}" == "--migrate" ]]; then
  echo "== DB 테이블을 최신 상태로 만듭니다"
  compose run --rm --pull always migrate
fi

echo "== $TAG 버전을 받아 실행합니다"
compose pull
compose up --detach --remove-orphans

echo "== 서버와 DB, Redis 연결을 확인합니다"
check() {
  for _ in $(seq 30); do
    if curl -fsS -o /dev/null --max-time 5 "$1" 2>/dev/null; then echo "정상: $1"; return; fi
    sleep 2
  done
  echo "실패: $1"
  compose logs --tail 30 gateway-api console-api
  exit 1
}
check http://localhost:8002/health/db
check http://localhost:8002/health/redis
check http://localhost:8001/health/db
check http://localhost:3001/api/health/db   # 콘솔 화면. 로그인하지 않아도 답하는 주소다

# 라우터가 없어도 prism-auto는 prism-smart로 답하므로, 켜지지 않으면 배포를 멈추지 않고 알리기만 한다
router_ready() { compose exec -T router-api python -c 'import urllib.request as u; u.urlopen("http://localhost:8000/health", timeout=3)' >/dev/null 2>&1; }
ROUTER=""
for _ in $(seq 30); do
  if router_ready; then ROUTER=ok; break; fi
  sleep 2
done
if [[ -n "$ROUTER" ]]; then
  echo "정상: router-api"
else
  echo "실패: router-api가 켜지지 않아 prism-auto가 모두 prism-smart로 간다 (배포는 계속한다)"
  compose logs --tail 30 router-api
fi

docker image prune --all --force --filter "until=168h" >/dev/null   # 7일 지난 이미지를 지워 디스크를 비운다
echo "== 배포 완료: $TAG"
