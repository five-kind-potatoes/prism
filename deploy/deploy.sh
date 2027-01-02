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
# 콘솔이 게이트웨이를 부를 때 쓰는 Prism 키. 콘솔에서 발급해 넣는다
CONSOLE_PRISM_KEY=$(optional CONSOLE_PRISM_KEY)
[[ -n "$CONSOLE_PRISM_KEY" ]] || echo "== /prism/CONSOLE_PRISM_KEY가 없어 가드레일의 문장 시험과 AI 추천을 쓸 수 없습니다"
# 보안 모델의 스위치. 모델을 둔 S3 폴더(s3://버킷/폴더)를 적으면 켜지고, 지우고 다시 배포하면 꺼진다
SECURITY_MODEL_S3=$(optional SECURITY_MODEL_S3)
# 난이도 판단을 돕는 작은 LLM의 주소(http://GPU서버:8001). 없으면 라우터가 글 특징만으로 판단한다
ROUTER_LLM_URL=$(optional ROUTER_LLM_URL)
export DATABASE_URL REDIS_URL PROVIDER_KEY_SECRET ADMIN_TOKEN LOCAL_LLM_URL CONSOLE_PRISM_KEY ROUTER_LLM_URL

REGISTRY="$(aws sts get-caller-identity --query Account --output text).dkr.ecr.$AWS_DEFAULT_REGION.amazonaws.com"
export REGISTRY
aws ecr get-login-password | docker login --username AWS --password-stdin "$REGISTRY"

compose() { docker compose --project-name prism --file compose.aws.yml "$@"; }

if [[ "${2:-}" == "--migrate" ]]; then
  echo "== DB 테이블을 최신 상태로 만듭니다"
  compose run --rm --pull always migrate
fi

# 모두 받고 확인한 뒤에 폴더 이름을 바꾸므로, 폴더가 있으면 이미 받은 버전이다
get_model() {
  local to="models/$SECURITY_MODEL"
  [[ -d "$to" ]] && return
  echo "== 보안 모델 $SECURITY_MODEL 을 받습니다"
  rm -rf "$to.new"
  aws s3 cp --recursive --only-show-errors "${SECURITY_MODEL_S3%/}/$SECURITY_MODEL/" "$to.new/" \
    && (cd "$to.new" && sha256sum --check --quiet SHA256SUMS && [[ -f model.onnx ]]) \
    && mv "$to.new" "$to"
}
if [[ -z "$SECURITY_MODEL_S3" ]]; then
  echo "== /prism/SECURITY_MODEL_S3가 없어 이름, 주소, 기밀 질문은 검사하지 않습니다"
else
  export SECURITY_MODEL=one/v1   # S3 폴더 안의 모델 버전
  # 모델을 받지 못해도 주소는 넘긴다. 비워 두면 이름과 주소를 가리지 않고 LLM에 보내게 된다
  export PII_URL=http://inference-api:8000
  get_model || { echo "실패: 보안 모델을 받지 못했다"; unset SECURITY_MODEL; }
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

ask_router() { compose exec -T inference-api python -c "import urllib.request as u; u.urlopen('http://localhost:8000$1', timeout=3)" >/dev/null 2>&1; }
# 라우터가 없어도 prism-auto는 prism-smart로 답하므로, 켜지지 않으면 배포를 멈추지 않고 알리기만 한다
ROUTER=""
for _ in $(seq 30); do
  if ask_router /health; then ROUTER=ok; break; fi
  sleep 2
done
if [[ -n "$ROUTER" ]]; then
  echo "정상: inference-api"
else
  echo "실패: inference-api가 켜지지 않아 prism-auto가 모두 prism-smart로 간다 (배포는 계속한다)"
  compose logs --tail 30 inference-api
fi
if [[ -n "$SECURITY_MODEL_S3" ]]; then
  if ask_router /health/security; then echo "정상: 보안 모델"
  else echo "실패: 보안 모델이 켜지지 않아, 이름이나 주소를 담은 가드레일이 질문을 모두 막는다 (배포는 계속한다)"; fi
fi

docker image prune --all --force --filter "until=168h" >/dev/null   # 7일 지난 이미지를 지워 디스크를 비운다
echo "== 배포 완료: $TAG"
