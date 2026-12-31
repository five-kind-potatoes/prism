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
# 없어도 되는 값. 값이 없을 때만 비워 두고, 조회에 실패한 것이면 다른 값처럼 배포를 멈춘다
error=$(mktemp)
optional() {
  param "$1" 2>"$error" && return
  cat "$error" >&2
  grep -q ParameterNotFound "$error"
}
LOCAL_LLM_URL=$(optional LOCAL_LLM_URL)
[[ -n "$LOCAL_LLM_URL" ]] || echo "== /prism/LOCAL_LLM_URL이 없어 사내 LLM 없이 배포합니다"
# 검사 서버(pii-api)의 스위치. 모델을 둔 S3 폴더(s3://버킷/폴더)를 적으면 켜지고, 지우고 다시 배포하면 꺼진다
PII_MODEL_S3=$(optional PII_MODEL_S3)
export PII_MODEL=pii-name-address/v2-onnx CONFIDENTIAL_MODEL=confidential/v1   # S3 폴더 안의 모델 버전
export DATABASE_URL REDIS_URL PROVIDER_KEY_SECRET ADMIN_TOKEN LOCAL_LLM_URL

REGISTRY="$(aws sts get-caller-identity --query Account --output text).dkr.ecr.$AWS_DEFAULT_REGION.amazonaws.com"
export REGISTRY
aws ecr get-login-password | docker login --username AWS --password-stdin "$REGISTRY"

compose() { docker compose --project-name prism --file compose.aws.yml "$@"; }

if [[ "${2:-}" == "--migrate" ]]; then
  echo "== DB 테이블을 최신 상태로 만듭니다"
  compose run --rm --pull always migrate
fi

# 모델을 S3에서 받는다. 모두 받고 확인한 뒤에 폴더 이름을 바꾸므로, 폴더가 있으면 이미 받은 버전이다
get_models() {
  local model
  for model in "$PII_MODEL" "$CONFIDENTIAL_MODEL"; do
    [[ -d "models/$model" ]] && continue
    echo "== 모델 $model 을 받습니다"
    rm -rf "models/$model.new"
    aws s3 cp --recursive --only-show-errors --exclude weights.pt "${PII_MODEL_S3%/}/$model/" "models/$model.new/" \
      && (cd "models/$model.new" && sha256sum --check --quiet --ignore-missing SHA256SUMS && [[ -f model.onnx ]]) \
      && mv "models/$model.new" "models/$model" || return 1
  done
}

echo "== $TAG 버전을 받아 실행합니다"
compose pull
if [[ -z "$PII_MODEL_S3" ]]; then
  echo "== /prism/PII_MODEL_S3가 없어 이름, 주소, 기밀 질문은 검사하지 않습니다"
  compose rm --stop --force pii-api
else
  # 준비하지 못해도 주소는 넘긴다. 비워 두면 이름과 주소를 가리지 않고 LLM에 보내게 된다
  export PII_URL=http://pii-api:8000
  if get_models && compose pull pii-api; then export COMPOSE_PROFILES=pii; else echo "실패: 검사 서버의 모델이나 이미지를 받지 못했다"; fi
fi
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

# 밖에서 접속할 수 없는 서버. 켜지지 않으면 배포를 멈추지 않고 알리기만 한다
check_inside() {   # 서비스 이름, 켜지지 않았을 때 생기는 일
  for _ in $(seq 30); do
    if compose exec -T "$1" python -c 'import urllib.request as u; u.urlopen("http://localhost:8000/health", timeout=3)' >/dev/null 2>&1; then
      echo "정상: $1"
      return
    fi
    sleep 2
  done
  echo "실패: $1가 켜지지 않아 $2 (배포는 계속한다)"
  compose logs --tail 30 "$1" || true
}
check_inside router-api "prism-auto가 모두 prism-smart로 간다"
[[ -z "$PII_MODEL_S3" ]] || check_inside pii-api "이름이나 주소를 담은 가드레일이 질문을 모두 막는다"

docker image prune --all --force --filter "until=168h" >/dev/null   # 7일 지난 이미지를 지워 디스크를 비운다
echo "== 배포 완료: $TAG"
