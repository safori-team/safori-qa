# Discord 작업 봇

일반 요청과 장애 분석을 스레드 단위로 처리한다. [#14](https://github.com/safori-team/safori-qa/issues/14)의 첫 구현이다. QA 콘솔 Lambda와 분리해 **상시 실행되는 Node.js 프로세스 한 개와 영속 디스크**에서 실행한다. 기존 deploy 워크플로는 이 봇을 배포하지 않는다.

## 먼저 읽기 전용으로 시작

1. 비공개 작업 채널에만 접근 가능한 Discord 봇을 설치한다. 개발자 포털에서 [Message Content Intent](https://docs.discord.com/developers/events/gateway#message-content-intent)를 활성화한다. 채널 보기, 메시지 기록 읽기, 메시지 전송, 스레드에 메시지 보내기가 필요하다. 봇이 스레드를 만들 때는 공개 스레드 생성 권한도 필요하다. 공개 스레드는 상위 채널을 볼 수 있는 사람이 열람할 수 있다.
2. Node 22.13 이상에서 아래 명령을 실행한다. 개인 키 파일은 저장소 밖에 둔다.

```sh
cd bot
npm ci --ignore-scripts
cp .env.example .env
chmod 600 .env
```

3. `.env`에 봇 토큰, 서버 ID, 상위 텍스트 채널 ID, 허용한 Discord 사용자 ID 목록(`DISCORD_USERS`, 쉼표 구분)을 지정한다. Gemini의 API 키·모델 ID를 지정하고 아래에서 실행 방식을 고른다. 판단 모델은 Gemini다. 다른 제공자로 자동 우회하지 않는다.
4. `node --env-file=.env main.js`를 실행한다. 시스템 서비스라면 환경변수를 주입하고 `npm start`로 실행해도 된다. 작업 디렉터리는 `bot/`이다. 중복 인스턴스를 띄우지 않는다.
5. 허용된 채널 아래 봇이 볼 수 있는 스레드에서 “로그인 실패를 검증할 시나리오를 정리해 줘”라고 입력한다. “Claude로 실패 조건도 검토해 줘”, “어디까지 됐어?”, “작업 멈춰 줘”, “재개해 줘”, “이 작업은 끝내자”로 이어간다. 채널 본문에서 새 스레드를 자동 생성하려면 전용 채널에서만 `ALLOW_CHANNEL_REQUESTS=true`를 사용한다.

슬래시 명령과 멘션은 필요 없다. 봇·웹훅·시스템·중복 메시지는 제외한다. 먼저 메시지를 보낸 작업 소유자 또는 운영자가 중단·재개·종료할 수 있다. 중단은 이미 전송한 외부 요청을 되돌리지 않는다. 재개 후에는 다음 지시를 보낸다. 장애의 인수와 종료는 `DISCORD_OPERATORS`에 지정한 당직자가 담당한다. 이 ID들도 `DISCORD_USERS`에 포함해야 한다.

### OpenAI 실행 방식

- **개인 ChatGPT 구독** — 예제의 `OPENAI_MODE=codex`를 유지한다. 봇과 같은 OS 계정에 Codex CLI를 설치하고 `codex login`에서 ChatGPT로 로그인한다. `codex login status`가 `Logged in using ChatGPT`인지 확인한다. `OPENAI_API_KEY`와 `OPENAI_MODEL`은 비워 둔다. `DISCORD_USERS`에는 본인 ID 하나만 넣고 혼자 사용하는 비공개 채널과 신뢰하는 호스트에서 실행한다. 로그인한 호스트가 켜져 있어야 한다.
- **API** — `OPENAI_MODE=api`에서 OpenAI 또는 Anthropic 키와 모델 ID를 하나 이상 설정한다. 기존 설정과의 호환을 위해 모드를 생략하면 API 방식이다. Anthropic은 어느 모드든 키와 모델을 함께 설정했을 때만 사용하며 별도 과금된다.
- 구독 모드는 [Codex CLI의 저장된 인증](https://developers.openai.com/codex/noninteractive)을 사용해 임시 디렉터리에서 읽기 전용으로 실행한다. API 인증으로 로그인했거나 CLI 실행이 실패하면 중단한다. 유료 API로 재시도하지 않는다. Gemini 판단과 GitHub 발행·검증 절차는 동일하다. 비공개 채널에 들어오는 입력도 신뢰할 수 없는 자료로 취급하고 운영 호스트의 인증 파일을 복사하지 않는다.

**데이터 경계** — 허용된 사람의 메시지는 잡담 분류에도 Gemini로 전송될 수 있다. 최근 8회 대화와 선택한 코드·PR 변경점이 외부 모델에 전달될 수 있다. 정규식 필터는 일부 인증값과 개인정보만 인식한다. 실사용자 데이터나 로그 원문, 비밀값을 입력하지 않는다. 모든 참여자가 대상 저장소와 결과를 볼 수 있는 전용 채널만 사용한다. DB와 백업 접근을 제한한다. 완료된 작업과 중복 방지·판단 기록은 30일 후 정리한다. 제공자별 사용량 한도는 각 계정에도 설정한다.

## GitHub 검토 및 변경

- 설치한 GitHub App 한 개에 대상 저장소 하나만 허용한다. `TASK_REPOSITORY=owner/repo`, `TASK_BASE`, 변경 가능한 디렉터리 목록 `TASK_PATHS`(끝에 / 포함), 앱 ID, 설치 ID, PEM 경로를 설정한다. 읽기에는 Contents와 Pull requests 읽기 권한이 필요하다. `REPORT_CHECKS=true`는 Checks 읽기도 필요하며 완료된 검사 결과를 매분 확인한다.
- “23번 PR에서 빠진 테스트를 찾아줘”처럼 질문한다. 대상은 설정한 저장소로 고정한다. 변경 파일 최대 100개에서 허용 경로의 diff를 추린다. 저장소 전체에 대한 질의나 임의 명령 실행을 지원하지 않는다.
- 변경을 허용할 작성자를 `DISCORD_WRITERS`에 추가한다. 작업 소유자 또는 운영자여야 한다. “빈 입력 테스트를 추가해 줘”는 패치를 검증하고, “빈 입력 테스트를 추가하고 Draft PR까지 만들어 줘”는 발행도 요청한다. 기존 봇 PR의 후속 변경은 같은 브랜치에 반영한다.
- 변경 시 모델이 허용된 파일 목록 중 최대 6개를 고른다. 편집은 정확한 원문 교체와 파일 추가만 받는다. 인증·권한·비밀·배포 관련 파일 이름은 추가 차단한다. 경로 규칙이 동작의 안전성을 증명하지는 않는다. 신뢰된 코드와 검증용 저장소부터 적용한다.

### Docker 검증

전용 검증 호스트에 대상 저장소의 신뢰된 bare 미러를 준비하고 **외부 동기화 작업**으로 최신 기준 커밋과 봇 브랜치를 가져온다. 봇은 미러에 쓰지 않는다. `TASK_MIRROR`에 절대 경로를 지정한다. 다음은 safori-qa용 예시다.

```sh
# 저장소 루트에서 실행
docker build -f bot/Dockerfile.verify -t safori-qa-verify:local .
docker image inspect --format '{{.Id}}' safori-qa-verify:local
```

출력된 `sha256:...` 이미지 ID 또는 레지스트리의 고정 digest를 `TASK_TEST_IMAGE`에 지정한다. 다른 저장소에는 그 저장소 전용 신뢰 이미지가 필요하다. 이미지는 네트워크 없이 UID 65534에서 읽기 전용 `/src`를 검사하고 쓰기는 `/tmp`만 사용해야 한다. 0은 성공, 1은 테스트 실패, 기타 종료는 검증 환경 오류다. 변경안이 이미지·검사 명령·마운트를 선택할 수 없다. Docker 접근 권한이 있는 봇 호스트를 운영 서버와 분리한다. 이 검증기는 Docker 소켓이 없는 Fargate에서 그대로 실행할 수 없다.

기본값 `PUBLISH_DRAFT=false`는 발행하지 않는다. 테스트 저장소에서 결과를 확인한 뒤 GitHub App의 Contents와 Pull requests에 쓰기를 허용하고 발행을 켠다. 보호 브랜치 우회 권한을 주지 않는다. 봇의 `fix/task-<스레드 ID>`에만 쓰고, 사람이 커밋하거나 기준 브랜치가 바뀌면 보류한다. 발행 응답이 유실된 경우 다음 변경 요청에서 기존 PR을 먼저 조회한다. 브랜치만 남은 경우 운영자가 확인한다. 머지·배포·롤백은 자동화하지 않는다.

## 장애 수신과 외부 점검

- `ALERT_PORT`를 설정하면 봇 준비 후 루프백에서만 수신한다. TLS 프록시를 앞에 두고 아래 두 POST 경로만 전달한다. 본문은 512 KB까지 허용한다. 원본 본문을 로그에 남기지 않는다.
- `/sentry`는 Issue Alert의 `data.event`에서 `event_id`, `environment`, `tags.endpoint`, `tags.http_status`를 읽는다. [Sentry-Hook-Signature](https://docs.sentry.io/integrations/integration-platform/webhooks/)를 `SENTRY_SECRET`으로 검사한다.
- `/grafana`는 각 alert의 fingerprint, startsAt, status, labels(env, route, severity)를 사용한다. [Grafana HMAC 서명](https://grafana.com/docs/grafana/latest/alerting/configure-notifications/manage-contact-points/integrations/webhook-notifier/)에 `GRAFANA_SECRET`, 서명 헤더 `X-Grafana-Alerting-Signature`, 시각 헤더 `X-Grafana-Timestamp`를 지정한다. 오류율 임계값은 Grafana에서 설정한다.
- 환경별로 봇·채널·저장소·DB를 분리한다. `ALERT_ENVIRONMENTS`에 수신할 환경명만 열거하고, `ALERT_ROUTES`에 실제 endpoint나 route를 정제된 라우트 이름으로 매핑한다. 같은 환경·라우트의 열린 장애는 한 스레드로 묶는다. Grafana의 resolved 신호와 담당자의 종료 지시가 필요하다.
- `LOKI_URL`은 query_range 전체 주소, `LOKI_SELECTOR`는 고정 스트림 선택자, `LOKI_AUTH`는 읽기 전용 Authorization 값이다. 이벤트의 `labels.trace_id` 또는 `contexts.api.trace_id`로 10분 내 로그를 조회한다. 스트림 라벨 `deployment_environment`와 `service_version`(40자리 Git SHA), JSON 로그의 `trace_id`, `route`(매핑 후 이름), `status`, `stacktrace`가 필요하다. 일치한 Java 프레임과 SHA만 모델로 보낸다. 실제 앱과 서버에서 이 필드를 수집하도록 설정해야 한다.
- `AUTO_FIX=false`가 기본이다. 켜도 근거가 없으면 조사만 수행한다. 자동 수정은 새 회귀 테스트 파일을 요구한다. 배포본과 기준 커밋에서 기존 테스트 통과, 새 테스트 실패, 패치 적용 후 전체 통과를 검사한다. 실제 발행에는 별도로 `PUBLISH_DRAFT=true`와 Gemini의 동일 검증 ID 승인이 필요하다.
- 별도 호스트에서 `node --env-file=.probe.env probe.js`를 실행한다. 이 프로세스에는 `PROBE_URL`, `PROBE_RECEIVER`(수신기의 /grafana HTTPS URL), `GRAFANA_SECRET`, `ALERT_ENV`, 예비 알림용 `PAGE_WEBHOOK`만 제공한다. 봇의 라우트 매핑에 `"health":"health"`를 포함한다. 30초마다 점검하고 3회 연속 실패면 봇과 독립적으로 예비 알림을 전송한다. 20회 연속 성공 후 복구 신호를 보낸다. 봇에도 `PAGE_WEBHOOK`을 설정하면 P1 미인수 5분 후 재호출한다. 단일 지점 점검이므로 운영 전 다중 지점 확인이 필요하다.

## 검증과 제한

루트에서 `npm ci && npm test`로 기존 QA와 봇 테스트를 함께 실행한다. 봇 폴더의 `npm test`는 봇만 검사한다. 테스트는 임시 SQLite, 로컬 HTTP, 모의 모델과 GitHub를 사용한다. 실제 Discord·모델·GitHub App 연결, 서버 언어별 검증 이미지와 미러 동기화, 운영 관찰은 별도다. 재시작 시 진행 중이던 작업은 자동 재발행하지 않고 인계한다. 메모리 대기열은 재시작 시 소실될 수 있다. 아직 분산 작업 큐, 다중 인스턴스, 자동 요금 제한은 제공하지 않는다.
