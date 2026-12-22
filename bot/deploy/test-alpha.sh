#!/usr/bin/env bash
# GitHub의 일회용 러너에서만 실행한다
set -euo pipefail
[[ "${RUNNER_ENVIRONMENT:-}" == github-hosted ]] || exit 1
[[ -z "$(docker ps -aq --filter name=^/safori-ai)" ]] || exit 1
export TEST_IMAGE=$1 REAL_DOCKER
REAL_DOCKER=$(command -v docker)
work=$(mktemp -d)
mkdir -p "$work"/{bin,config,state/codex}
chmod 1777 "$work/state"
touch "$work/state/codex/session-marker"
yq -r '.mainSteps[0].inputs.runCommand[0]' bot/deploy/alpha.ssm.yml > "$work/deploy.sh"
export SSM_CurrentContainer=safori-ai SSM_ImageDigest="sha256:$GITHUB_SHA${GITHUB_SHA:0:24}"

# AWS 연결은 차단하고 ECR 이미지 대신 이 커밋에서 빌드한 이미지로 교체한다
cat > "$work/bin/aws" <<'SH'
#!/usr/bin/env bash
case "$1 $2" in
  'sts get-caller-identity') echo 000000000000 ;;
  'ecr get-login-password') echo test ;;
  *) exit 1 ;;
esac
SH
cat > "$work/bin/docker" <<'SH'
#!/usr/bin/env bash
set -eu
case "$1" in
  --config)
    case "$3" in
      login) cat >/dev/null ;;
      pull) [[ "$4" == "000000000000.dkr.ecr.ap-northeast-2.amazonaws.com/safori-qa-discord-bot@$SSM_ImageDigest" ]] ;;
      *) exit 1 ;;
    esac ;;
  create) exec "$REAL_DOCKER" "${@:1:$#-1}" "$TEST_IMAGE" ;;
  *) exec "$REAL_DOCKER" "$@" ;;
esac
SH
chmod +x "$work/bin/"*
export PATH="$work/bin:$PATH"

# Discord 게이트웨이만 대체하고 실제 main.js와 SQLite 초기화를 실행한다
cat > "$work/config/discord.cjs" <<'JS'
const { Client, Events, ChannelType } = require('/opt/bot/node_modules/discord.js');
const fs = require('node:fs');
Client.prototype.login = async function () {
  fs.accessSync(process.env.CODEX_HOME + '/session-marker');
  fs.mkdtempSync('/tmp/qa-');
  this.channels.fetch = async () => ({ type: ChannelType.GuildText, guildId: 'test' });
  this.emit(Events.ClientReady, this);
  setInterval(() => {}, 10000);
};
JS
touch "$work/config/bot.env"
cert=/etc/ssl/certs/ca-certificates.crt
docker network create --internal safori-ci
old=$(docker run -d --name safori-ai --network safori-ci --restart unless-stopped \
  --user 1000:1000 --read-only --tmpfs /tmp:rw,nosuid,nodev,size=64m \
  -v "$work/config:/config:ro" -v "$work/state:/state" -v "$cert:$cert:ro" \
  "$TEST_IMAGE" node -e 'process.on("SIGTERM", () => process.exit()); setInterval(() => {}, 10000)')

# 잘못된 설정으로 시작한 새 봇은 제거하고 기존 봇을 복구한다
if sh "$work/deploy.sh" > "$work/failure.log" 2>&1; then exit 1; fi
cat "$work/failure.log"
grep -Fq '새 봇 종료' "$work/failure.log"
[[ "$(docker inspect -f '{{.Id}} {{.State.Running}}' safori-ai)" == "$old true" ]]

cat > "$work/config/bot.env" <<'ENV'
DISCORD_TOKEN=test
DISCORD_GUILD_ID=test
DISCORD_CHANNEL_ID=test
OPENAI_MODE=codex
TASK_DB=/state/tasks.sqlite
NODE_OPTIONS=--require=/config/discord.cjs
ENV
sh "$work/deploy.sh"
[[ "$(docker inspect -f '{{.State.Status}} {{.Name}}' "$old")" == 'exited /safori-ai-before-'* ]]
[[ "$(docker inspect -f '{{.State.Running}} {{.HostConfig.ReadonlyRootfs}} {{.HostConfig.RestartPolicy.Name}} {{.HostConfig.NetworkMode}}' safori-ai)" == 'true true unless-stopped safori-ci' ]]
test -s "$work/state/tasks.sqlite"
docker rm -f safori-ai "$old"
docker network rm safori-ci
