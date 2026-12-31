#!/usr/bin/env bash
# 시연용 챗봇 VM에서 1분마다 실행된다 (demo-update.timer)
# deploy 브랜치의 챗봇 코드가 바뀌었으면 새로 만들어 교체하고, 응답하지 않으면 이전 이미지로 되돌린다
# 실패한 버전 다시 시도: bash update.sh --force
set -euo pipefail

SITE=ai.junglecompany.site
IMAGE=demo-client-app

compose() { sudo docker compose -f deploy/demo/compose.yml "$@"; }

# VM 안에서 HTTPS로 첫 화면을 열어 본다. 최대 1분 기다린다
is_up() {
  local i
  for i in $(seq 20); do
    curl -fsS -m 5 -o /dev/null --resolve "$SITE:443:127.0.0.1" "https://$SITE/" 2>/dev/null && return 0
    sleep 3
  done
  return 1
}

main() {
  cd "$(dirname "$(readlink -f "$0")")/../.."
  exec 9>.git/demo-update.lock
  flock -n 9 || exit 0   # 앞의 실행이 끝나지 않았으면 이번에는 건너뛴다

  # tried: 마지막으로 시도한 버전, running: 지금 실행 중인 버전
  local tried=.git/demo-tried running=.git/demo-running old new
  old=$(cat "$running" 2>/dev/null || true)
  git fetch -q origin deploy
  new=$(git rev-parse FETCH_HEAD)
  if [ "${1:-}" = --force ]; then
    old=""
  elif [ "$(cat "$tried" 2>/dev/null)" = "$new" ]; then
    exit 0
  fi

  local before
  before=$(git rev-parse HEAD)
  git checkout -q --detach "$new"
  # 실패해도 1분마다 다시 만들지 않도록 먼저 적어 둔다
  echo "$new" > "$tried"
  if [ -n "$old" ] && git diff --quiet "$old" "$new" -- client-app deploy/demo prism-setup console-web/src/toolSetup.ts .dockerignore; then
    echo "$new" > "$running"
    echo "챗봇은 바뀌지 않음: ${new:0:7}"
    exit 0
  fi

  echo "새 버전 만들기: ${new:0:7}"
  sudo docker tag "$IMAGE:latest" "$IMAGE:previous" 2>/dev/null || true
  compose build client-app   # 여기서 실패하면 실행 중인 챗봇은 그대로다
  if compose up -d && is_up; then
    echo "$new" > "$running"
    sudo docker image prune -f >/dev/null
    sudo docker builder prune -f --filter until=168h >/dev/null
    echo "교체 완료: ${new:0:7}"
    exit 0
  fi

  echo "새 버전이 응답하지 않아 이전 이미지로 되돌림" >&2
  git checkout -q --detach "$before"
  sudo docker tag "$IMAGE:previous" "$IMAGE:latest"
  compose up -d --no-build
  exit 1
}

main "$@"; exit   # 실행 중에 이 파일이 바뀌어도 영향받지 않게 한 번에 읽는다
