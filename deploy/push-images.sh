#!/bin/bash
# 이미지를 만들어 ECR에 올린다. 저장소의 맨 위 폴더에서 실행한다. 버전은 현재 커밋의 앞 7자리
set -euo pipefail
export AWS_DEFAULT_REGION=ap-northeast-2
TAG=$(git rev-parse HEAD | cut -c1-7)
REGISTRY="$(aws sts get-caller-identity --query Account --output text).dkr.ecr.$AWS_DEFAULT_REGION.amazonaws.com"
aws ecr get-login-password | docker login --username AWS --password-stdin "$REGISTRY"

push() {   # 이미지 이름, 폴더, [추가 docker build 옵션...]
  local name="$1" dir="$2"
  shift 2
  if aws ecr describe-images --repository-name "prism/$name" --image-ids "imageTag=$TAG" >/dev/null 2>&1; then
    echo "== prism/$name:$TAG 이미 있음"   # 같은 버전은 덮어쓸 수 없으므로 다시 실행하면 건너뛴다
    return
  fi
  echo "== prism/$name:$TAG"
  docker build --platform linux/amd64 --tag "$REGISTRY/prism/$name:$TAG" "$@" "$dir"
  docker push --quiet "$REGISTRY/prism/$name:$TAG"
}
push migrate db
push gateway-api gateway-api
push console-api console-api
push fake-llm fake-llm
push console-web . --file console-web/Dockerfile --build-arg "PRISM_GATEWAY_URL=${PRISM_GATEWAY_URL:-https://api.prism-gateway.site}" --build-arg "PRISM_CONSOLE_URL=${PRISM_CONSOLE_URL:-https://console.prism-gateway.site}"
push router-api router-api
# 검사 서버는 꺼 둘 수 있으므로, ECR에 저장소가 없어도 나머지 배포를 멈추지 않는다
push pii-api pii-api || echo "::warning::prism/pii-api 이미지를 올리지 못했다. 검사 서버를 켤 수 없다"
