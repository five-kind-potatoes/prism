#!/bin/bash
# 서버를 1대씩 ALB에서 빼고, 새 버전을 배포하고, 다시 넣는다. GitHub Actions에서 실행한다
#   bash deploy/rollout.sh 버전 --migrate   첫 서버에서 DB 테이블도 바꾼다
#   bash deploy/rollout.sh 버전             롤백할 때
set -euo pipefail
export AWS_DEFAULT_REGION=ap-northeast-2
cd "$(dirname "$0")"

VERSION="${1:-}"
MIGRATE="${2:-}"
[[ "$VERSION" =~ ^[0-9a-f]{7}$ ]] || { echo "버전은 커밋 앞 7자리여야 한다: $VERSION"; exit 1; }
aws ecr describe-images --repository-name prism/gateway-api --image-ids "imageTag=$VERSION" >/dev/null \
  || { echo "ECR에 없는 버전이다: $VERSION"; exit 1; }

# 롤백할 때는 그 버전의 실행 설정을 쓴다. 나중에 추가한 프로그램은 이전 버전의 이미지가 없기 때문이다
if [[ -z "$MIGRATE" ]]; then
  # GitHub Actions는 최신 커밋만 받으므로 이전 커밋도 받는다
  if [[ "$(git rev-parse --is-shallow-repository)" == true ]]; then git fetch --quiet --unshallow; fi
  for file in compose.aws.yml deploy.sh; do
    git show "$VERSION:./$file" > "$file.old" || { echo "이 버전에는 배포 설정이 없다: $VERSION"; exit 1; }
    mv "$file.old" "$file"
  done
fi

GROUP=$(aws elbv2 describe-target-groups --names prism-gateway --query 'TargetGroups[0].TargetGroupArn' --output text)
healthy() { aws elbv2 describe-target-health --target-group-arn "$GROUP" --query "TargetHealthDescriptions[?TargetHealth.State=='healthy'].Target.Id" --output text; }

SERVERS=$(aws ec2 describe-instances --filters 'Name=tag:Name,Values=prism-ec2-*' 'Name=instance-state-name,Values=running' \
  --query 'Reservations[].Instances[].[Tags[?Key==`Name`]|[0].Value,InstanceId]' --output text | sort | awk '{print $2}')
[[ -n "$SERVERS" ]] || { echo "실행 중인 서버가 없다"; exit 1; }

# 요청을 받지 않는 서버부터 배포해야 정상 서버가 하나도 없는 순간이 생기지 않는다
UP=" $(healthy | tr '\t\n' '  ') "
ORDER=""
for id in $SERVERS; do [[ "$UP" == *" $id "* ]] || ORDER+="$id "; done
for id in $SERVERS; do [[ "$UP" == *" $id "* ]] && ORDER+="$id "; done

# 서버가 읽을 배포 파일을 올린다. Parameter Store는 4KB가 넘거나 {{}}가 든 값을 받지 않으므로 압축해서 넣는다
aws ssm put-parameter --name /prism/deploy/compose --value "$(gzip -9 < compose.aws.yml | base64 -w0)" --type String --overwrite >/dev/null
aws ssm put-parameter --name /prism/deploy/script --value "$(gzip -9 < deploy.sh | base64 -w0)" --type String --overwrite >/dev/null

run_on() {   # 서버 ID, deploy.sh에 넘길 값
  local params command status
  params=$(jq -n --arg args "$2" '{commands: [
    "set -e",
    "mkdir -p /opt/prism && cd /opt/prism",
    "export AWS_DEFAULT_REGION=ap-northeast-2",
    "aws ssm get-parameter --name /prism/deploy/compose --query Parameter.Value --output text | base64 -d | gunzip > compose.aws.yml",
    "aws ssm get-parameter --name /prism/deploy/script --query Parameter.Value --output text | base64 -d | gunzip > deploy.sh",
    "bash deploy.sh \($args)"
  ]}')
  command=$(aws ssm send-command --instance-ids "$1" --document-name AWS-RunShellScript --parameters "$params" --query Command.CommandId --output text)
  for _ in $(seq 180); do   # 최대 15분
    sleep 5
    status=$(aws ssm get-command-invocation --command-id "$command" --instance-id "$1" --query Status --output text 2>/dev/null || echo Pending)
    case "$status" in Pending|InProgress|Delayed) ;; *) break ;; esac
  done
  # 저장소가 공개라 로그도 공개된다. 서버의 전체 출력 대신 진행 상황만 보여 준다
  aws ssm get-command-invocation --command-id "$command" --instance-id "$1" --query StandardOutputContent --output text | grep -E '^(==|정상:|실패:)' || true
  [[ "$status" == Success ]] || { echo "::error::배포 실패 ($status). AWS 콘솔의 Systems Manager > Run Command에서 $command 의 출력을 확인한다"; return 1; }
}

NUMBER=0
for id in $ORDER; do
  NUMBER=$((NUMBER + 1))
  echo "::group::서버 $NUMBER에 $VERSION 배포"
  aws elbv2 deregister-targets --target-group-arn "$GROUP" --targets "Id=$id"
  aws elbv2 wait target-deregistered --target-group-arn "$GROUP" --targets "Id=$id"   # 진행 중인 답변이 끝나기를 기다린다

  # 실패하면 여기서 멈춘다. 이 서버는 ALB에서 빠진 상태로 남고, 나머지 서버가 이전 버전으로 계속 응답한다
  run_on "$id" "$VERSION $MIGRATE"
  MIGRATE=""

  aws elbv2 register-targets --target-group-arn "$GROUP" --targets "Id=$id"
  aws elbv2 wait target-in-service --target-group-arn "$GROUP" --targets "Id=$id"
  echo "::endgroup::"
done
echo "배포 완료: $VERSION"
