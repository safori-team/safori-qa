# Discord 작업 봇

지정한 Discord 채널과 그 아래 스레드에서 질문에 답하고 장애 알림을 분석한다

봇은 영속 디스크가 있는 호스트에서 Node.js 프로세스 하나로 실행한다
QA 콘솔의 Lambda 배포 워크플로와 별도로 봇을 배포한다

## 채널에서 호출하기

지정한 채널과 하위 스레드에서 누구나 `@`를 입력하고 목록에서 [봇을 선택해 멘션](https://docs.discord.com/developers/reference#message-formatting)할 수 있다
채널 본문에서 봇을 멘션하면 질문, 모니터링 조회, 작업 명령 모두 원본 메시지에 공개 스레드를 만들어 답한다
이미 스레드가 있으면 그 안에서 이어서 답한다
스레드를 만들지 못하면 요청을 실행하지 않고 채널에 오류만 안내한다
추가 지시, 대기 요청, 상태 확인과 중단을 포함해 매번 봇을 직접 멘션한다
봇 이름을 글자로만 적거나 답장에 자동으로 붙은 멘션만 있으면 응답하지 않는다

| 봇 멘션 뒤에 입력할 내용 | 동작 |
| --- | --- |
| `Grafana 분석해 줘` | 등록된 환경과 경로의 활성 알림을 심각도별로 요약 |
| `최근 24시간 실제 HTTP 오류 확인해 줘` | Grafana Tempo에 수집된 서버 요청의 HTTP 상태 코드별 건수와 5xx 비율을 표시 |
| `최근 30분 상태 코드별 건수와 5xx 비율 알려 줘` | 요청한 기간으로 집계하고 한국 시각으로 조회 기준 시각을 표시 |
| `Sentry 오류 확인해 줘` | 읽기 토큰이 있으면 최근 5분의 오류를 요약하고 웹훅만 연결한 경우 최근 24시간 수신 건수를 표시 |
| `Grafana랑 Sentry 접근 가능해?` | 두 API를 함께 조회하고 서비스별로 결과와 설정 누락 또는 오류를 표시 |
| `최근 배포한 통계 화면에서 빈 항목을 숨길 수 있어?` | 저장소가 정해지지 않았으면 이름을 묻고, 같은 스레드에서 원래 질문을 이어서 코드 확인 |
| `홈페이지 개인정보처리방침과 이용약관에서 업체명이 나오는 부분을 확인해 줘` | 요청한 공개 문서의 본문을 먼저 읽고 문서별 조회 결과와 링크를 표시 |
| `SAFORI-Server 기존 코드 접근 가능해?` | 등록 사용자가 선택한 저장소의 기준 커밋과 조회 가능한 파일 수, 검증과 발행 설정을 확인 |
| `SAFORI-Server에서 Sentry랑 Grafana 오류를 대조하고 통계 처리 코드를 분석해 줘` | 두 조회 결과를 대조하고 관련 소스에서 근거와 미확인 사항을 구분 |
| `SAFORI-Server에서 빈 입력 오류를 고쳐 줘` | 권한과 검증 조건에 따라 수정안을 제시하거나 검증 후 Draft PR을 생성 |
| `PR 없이 빈 입력 테스트를 추가해 줘` | 발행을 생략하고 허용된 범위에서 변경과 검증만 진행 |
| `로그인 실패 시나리오를 정리해 줘` | 기본 실행기에 질문 전달 |
| `Claude로 실패 조건을 검토해 줘` | 지정한 실행기에 질문 전달 |
| `핵심만 세 줄로 정리해 줘` | 같은 작성자의 진행 중인 Codex 답변에 추가 지시 전달 |
| `대기: 그다음에는 체크리스트로 정리해 줘` | 앞선 요청이 끝나면 처리 |
| `진행 상황` 또는 `멈춰 줘` | 모델을 호출하지 않고 현재 작업 확인 또는 중단 |

일반 멤버의 질문은 작성자별로 분리하고 기존 작업 이력이나 비공개 저장소를 전달하지 않는다
`DISCORD_USERS`에 등록한 사용자는 저장소 작업과 후속 대화를 이어갈 수 있다
봇, 웹훅, 시스템 메시지와 같은 ID의 재전송은 제외한다

### 처리 중에 보낸 메시지

- 기본 동작은 즉시 전달이며 `바로:`를 붙여도 같다
- Codex로 답변이나 검토 의견을 작성하는 중이면 같은 스레드에서 같은 작성자가 보낸 후속 지시를 [`turn/steer`](https://learn.chatgpt.com/docs/app-server#steer-an-active-turn)로 보낸다
  실행 중인 턴 ID와 서버가 수락한 ID가 일치해야 전달 완료를 알린다
- 다른 모델을 지정하거나 실행기가 중간 입력을 지원하지 않으면 새 질문에 바로 별도로 답한다
  원래 작업과 PR 상태는 유지한다
- `대기:` 또는 `[대기]`로 시작하는 요청은 순서대로 처리한다
  일반 멤버가 답변을 기다리는 중에 다음 질문을 대기시키면 본인이 요청한 직전 답변만 이어받는다
  저장소 조회와 변경, 자동 장애 작업은 같은 작업을 덮어쓰지 않도록 앞선 작업이 끝난 뒤 실행한다
- 발행을 시작하기 전 같은 작성자나 운영자가 `PR 올리지 마`를 바로 보내면 진행 중인 요청은 검증까지만 수행한다
- 작업 소유자나 운영자가 중단하면 진행 중인 실행과 대기 요청을 함께 취소한다
  이미 전송한 외부 요청은 되돌리지 않는다
  중단한 작업은 `재개해 줘`를 보낸 뒤 할 일을 적는다

## 먼저 읽기 전용으로 시작

1. 비공개 작업 채널에 접근 가능한 Discord 봇을 설치한다
   채널 보기, 메시지 기록 읽기, 메시지 전송, 공개 스레드 생성, 스레드에 메시지 보내기 권한이 필요하다
   공개 스레드는 상위 채널을 볼 수 있는 사람이 열람할 수 있다
   [비공개 스레드](https://docs.discord.com/developers/topics/threads#public-and-private-threads)는 상위 채널을 볼 수 있는 초대된 멤버와 스레드 관리 권한자가 열람할 수 있다
   [봇이 멘션된 메시지의 본문](https://docs.discord.com/developers/events/gateway#message-content-intent)은 Message Content Intent 없이 읽을 수 있다
2. Node 22.13 이상에서 아래 명령을 실행한다. 개인 키 파일은 저장소 밖에 둔다.

```sh
cd bot
npm ci --ignore-scripts
cp .env.example .env
chmod 600 .env
```

3. `.env`에 `DISCORD_TOKEN`, `DISCORD_GUILD_ID`, `DISCORD_CHANNEL_ID`를 입력하고 아래 실행기 중 하나 이상을 설정한다
4. `node --env-file=.env main.js`로 시작한다
   서비스에서 환경변수를 주입하면 `bot/`에서 `npm start`로 실행한다
5. 채널과 스레드에서 봇을 멘션한 뒤 `Grafana랑 Sentry 접근 가능해?`를 보내 서비스별 응답을 확인한다

`DISCORD_USERS`, `DISCORD_OPERATORS`, `DISCORD_WRITERS`에는 사용자 ID를 쉼표로 구분해 넣는다
작업 변경 권한이 있는 사람과 운영자는 `DISCORD_USERS`에도 포함한다
운영자는 장애를 인수하고 복구 신호를 받은 장애를 종료할 수 있다

### 실행기 설정

봇이 요청 종류와 실행기를 직접 정한다
기본 실행기는 OpenAI이며 Claude만 활성화하면 Claude를 사용한다
요청한 모델을 쓸 수 없으면 설정 확인을 안내한다

| 실행기 | 환경변수 | 최초 로그인 | 로그인 확인 |
| --- | --- | --- | --- |
| [ChatGPT 구독](https://developers.openai.com/codex/noninteractive) | `OPENAI_MODE=codex` | `codex login`에서 ChatGPT 선택 | `codex login status`에서 ChatGPT 확인 |
| [Claude 구독](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan) | `ANTHROPIC_MODE=claude` | `claude auth login --claudeai` | `claude auth status --json`에서 `authMethod`가 `claude.ai`이고 구독 종류가 표시되는지 확인 |

- Codex 구독의 기본값은 `CODEX_MODEL=gpt-6.3-astra`, `CODEX_REASONING_EFFORT=medium`이다. 모델과 추론 강도(`low`, `medium`, `high`, `xhigh`)를 바꿀 때는 구독에서 지원하는 조합을 지정하고 봇을 재시작한다. 진행 안내에 실제 전달하는 설정이 표시된다.
- 구독 모드는 봇을 실행하는 OS 계정에서 직접 로그인하고 해당 실행기의 API 키와 API용 모델 ID를 비워 둔다
  인증 파일과 토큰은 공유하지 않는다
- Codex의 중간 입력에는 전용 `CODEX_HOME`과 `codex app-server`를 사용한다
  사용자 `config.toml`이 있거나 파일 선택과 패치 생성처럼 정해진 형식의 응답이 필요하면 `codex exec --ignore-user-config`로 격리 실행한다
- Codex는 읽기 전용으로 실행하고 Claude Code에는 `--safe-mode`, `--restricted`, `--strict-mcp-config`, `--tools ""`를 적용한다
  구독 인증과 실행에 실패해도 API 키로 재시도하지 않는다
- API 모드는 실행 방식에 `api`를 지정하고 `OPENAI_API_KEY`와 `OPENAI_MODEL` 또는 `ANTHROPIC_API_KEY`와 `ANTHROPIC_MODEL`을 넣는다
  사용하지 않는 실행기는 모드, 키, 모델 ID를 모두 비워 둔다

### 데이터와 사용량

채널 멤버가 호출하면 봇에 연결한 실행기의 사용량이 차감되므로 팀 채널에는 팀에서 사용할 수 있는 계정과 한도를 설정한다
Claude 계정의 [Usage credits](https://support.claude.com/en/articles/12429409-manage-usage-credits-for-paid-claude-plans)를 활성화하면 구독 한도를 넘긴 사용량이 과금될 수 있다

등록한 사용자의 최근 대화 8회와 선택한 코드나 PR 변경점이 외부 모델로 전달될 수 있다
모든 참여자에게 열람 권한이 있는 전용 채널을 사용하고 개인정보, 원본 로그와 인증값을 입력하지 않는다
DB와 백업의 접근을 제한하며 완료된 작업과 중복 방지 기록, 처리 기록은 30일 후 정리한다

## 복합 요청 처리

등록 사용자는 한 스레드에서 여러 저장소를 읽기 전용으로 대조할 수 있다. 변경과 PR은 한 저장소에 한정한다.
`각 repo 접근 권한 확인해줘`는 보관되지 않은 공개 저장소를 조회한다. 비공개 저장소는 이름을 지정하고 채널별 읽기 권한을 통과해야 한다.
`프론트와 백엔드 구현을 비교해줘`처럼 프로필별 대상이 하나씩 명확하면 봇이 자동 선택한다.
일부 조회가 실패해도 성공한 대상과 실패한 범위를 분리해 전달한다. 같은 스레드와 작성자에 한해 15분 동안 `지금은?`, `다시 확인해줘`로 지표나 복수 저장소를 재조회할 수 있다.

서버가 요청자의 권한과 대상 저장소를 먼저 확인하고 명시적으로 요청한 모니터링 요약을 가져온다
이후 모델은 결과를 보면서 필요한 조회와 순서를 선택한다
모델이 선택할 수 있는 작업은 다음과 같다

| 조회 | 범위 |
| --- | --- |
| `sentry` | 등록된 오류 이벤트 통계 또는 웹훅 수신 건수 |
| `grafana` | 등록한 환경과 경로의 활성 알림 요약 |
| `grafana.http` | 지정한 서비스와 환경에서 수집한 서버 요청의 HTTP 상태 코드별 건수와 5xx 비율 |
| `cloudflare` | 운영자가 명시적으로 요청한 등록 호스트와 터널의 상태 |
| `feature.find` | 선택한 커밋의 허용 경로에서 경로명 일부로 검색하고 다음 구간 조회 |
| `feature.read` | 허용 목록에 있는 텍스트 파일의 내용 조회 |

서비스별 조회는 요청당 한 번이며 모델이 추가로 선택할 수 있는 조회는 최대 8회다
코드는 저장소별 조사 한 번에 최대 6개 파일을 선택할 수 있고 전달하는 소스의 JSON 크기는 8만 자 이내다
민감한 정보가 감지된 파일은 건너뛴다
서버가 파일과 기준 커밋을 확인한 뒤 원문이 한 번만 등장하는 교체 또는 새 파일 추가만 적용한다
모델이 임의 URL이나 명령을 실행하거나 검증과 발행을 직접 호출할 수 없다

`진행 상황`을 보내면 현재 조회나 검증 단계를 확인할 수 있다
추가 정보가 필요하면 봇이 같은 스레드에서 질문한다
저장소나 PR 번호를 답하면 조회는 이어가지만 변경을 계속하려면 수정 지시를 함께 적어야 한다

등록 사용자가 현재 프로젝트의 구현이나 변경 가능성을 물으면 읽기 전용으로 조사한다
일반 질문으로 분류됐더라도 모델이 코드 확인이 필요하다고 판단하면 저장소를 지정해 달라고 요청할 수 있다
모델이 저장소나 권한을 결정할 수는 없다
허용된 전체 목록에서 스택·경로·기능명과 일치하는 후보를 찾는다. 모델이 소스를 읽기 전에 질문하면 후보를 직접 조회하고, 잘못된 경로 선택과 반복 조회는 한 번 복구한다.
서버 오류 코드가 있으면 오류 정의와 관련 구현을 대조한다. 정의만 확인한 상태에서는 변경하지 않는다.
Expo 앱의 괄호 그룹과 동적 화면은 프로필 범위 안에서 읽기만 지원한다. 인증·비밀·배포 경로 차단은 유지한다.

홈페이지 공개 문서 질문은 일반 멤버도 할 수 있다
봇은 [개인정보처리방침](https://www.safori.cloud/privacy)과 [이용약관](https://www.safori.cloud/terms) 중 요청한 문서만 읽는다
사용자가 입력한 다른 주소와 리디렉션은 따라가지 않는다
본문에서 연락처 등 민감한 값을 가리고, 읽은 문서가 없으면 모델을 호출하지 않고 조회 실패를 알린다
저장소 파일을 지정한 질문에는 기존 권한 검사를 적용한다
공개 Safori-Web 저장소의 조직 기본 조회 경로에는 `app/privacy/`와 `app/terms/`가 포함된다
프로필에 `paths`를 지정하면 해당 목록만 사용하며 기본 변경 경로에는 두 디렉터리를 추가하지 않는다

## GitHub 검토 및 변경

- 단일 저장소는 `TASK_REPOSITORY=owner/repo`, `TASK_BASE`, `TASK_PATHS`로 지정한다
  허용 경로는 `/`로 끝나는 디렉터리를 쉼표로 구분한다
  여러 저장소는 [조직 설정](#조직-내-여러-저장소-연결)을 사용한다
- `23번 PR에서 빠진 테스트를 찾아줘` 또는 `MR #23 검토해 줘`로 검토를 요청한다
  변경 파일 최대 100개에서 허용 경로의 diff를 추린다
  인증, 권한, 비밀, 배포 관련 파일명과 허용 범위 밖의 경로는 차단한다
- 코드 변경은 `DISCORD_USERS`와 `DISCORD_WRITERS`에 모두 등록된 작업 소유자나 운영자가 명시적으로 요청해야 한다
  변경 권한이나 검증기가 없으면 허용된 코드에서 수정 방향과 테스트 방법만 제시한다
  자동 수신한 장애의 처리 조건은 [장애 수신과 외부 점검](#장애-수신과-외부-점검)을 따른다
- 격리 검증이 통과하고 발행이 켜져 있으면 별도로 PR을 요청하지 않아도 Draft PR을 생성한다
  `PR 없이`를 붙이면 기존 봇 PR의 후속 변경도 발행하지 않는다
  병합과 배포는 개발자가 결정한다

### GitHub App 연결

조직 소유의 비공개 GitHub App `safori-bot`을 만들고 **Only select repositories**에서 대상 저장소를 선택한다
이 연결은 GitHub 웹훅과 사용자 OAuth 승인이 필요 없다
[GitHub App 등록](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/registering-a-github-app) 후 앱 편집 화면의 [Credentials → Key pairs → New key](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/managing-private-keys-for-github-apps#generating-private-keys)에서 키를 만든다
다운로드한 PEM 파일은 저장소 밖에 두고 봇 계정에서만 읽을 수 있게 한다
`GITHUB_APP_ID`, `GITHUB_INSTALLATION_ID`, `GITHUB_PRIVATE_KEY_FILE`에 앱 ID와 설치 ID, 컨테이너 안의 키 파일 경로를 설정한다
개인 키와 토큰은 Discord나 Git에 올리지 않는다

| 용도 | 필요한 저장소 권한 |
| --- | --- |
| 조직 설치 목록 | Metadata 읽기 |
| 파일 목록과 소스 | Contents 읽기 |
| PR 검토 | Pull requests 읽기 |
| Draft PR 생성과 갱신 | Contents 및 Pull requests 읽기와 쓰기 |
| `REPORT_CHECKS=true`로 1분마다 검사 결과 확인 | Checks 읽기 |

조회 시 해당 저장소와 작업에 맞게 [설치 토큰 권한](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-an-installation-access-token-for-a-github-app)을 제한한다
발행 직전 GitHub에서 앱 이름과 소유 조직을 확인한다
`safori-bot[bot]`이 만든 열린 Draft PR만 갱신하며 개인 계정으로 대체하지 않는다

### Docker 검증

전용 검증 호스트에 대상 저장소의 신뢰된 bare 미러를 준비하고 **외부 동기화 작업**으로 최신 기준 커밋과 봇 브랜치를 가져온다. 봇은 미러에 쓰지 않는다. `TASK_MIRROR`에 절대 경로를 지정한다. 다음은 safori-qa용 예시다.

```sh
# 저장소 루트에서 실행
docker build -f bot/Dockerfile.verify -t safori-qa-verify:local .
docker image inspect --format '{{.Id}}' safori-qa-verify:local
```

출력된 `sha256:...` 이미지 ID 또는 레지스트리의 고정 digest를 `TASK_TEST_IMAGE`에 지정한다. 다른 저장소에는 그 저장소 전용 신뢰 이미지가 필요하다. 이미지는 네트워크 없이 UID 65534에서 읽기 전용 `/src`를 검사하고 쓰기는 `/tmp`만 사용해야 한다. 0은 성공, 1은 테스트 실패, 기타 종료는 검증 환경 오류다. 변경안이 이미지·검사 명령·마운트를 선택할 수 없다. Docker 접근 권한이 있는 봇 호스트를 운영 서버와 분리한다. 이 검증기는 Docker 소켓이 없는 Fargate에서 그대로 실행할 수 없다.

기본값 `PUBLISH_DRAFT=false`에서는 검증만 한다
발행 시 `feat/task-<스레드 ID>` 브랜치를 사용하고 보호 브랜치를 우회하거나 강제로 덮어쓰지 않는다
사람이 커밋하거나 기준 브랜치가 바뀌면 발행을 중단한다
발행 응답이 유실된 경우 다음 변경 요청에서 기존 PR을 먼저 확인한다
브랜치만 남은 경우 운영자가 확인한다

## 장애 수신과 외부 점검

### Discord의 Sentry 알림

alpha 봇 한 대가 개발과 운영 채널을 함께 처리한다. `ALERT_ENV=alpha`는 유지한다
`DISCORD_SENTRY_CHANNELS`에 개발 채널 ID를, `DISCORD_SENTRY_PRODUCTION_CHANNELS`에 운영 채널 ID를 쉼표로 구분해 넣는다
같은 채널을 양쪽에 지정할 수 없다. 운영 목록이 비어 있으면 운영 알림은 처리하지 않는다
`DISCORD_SENTRY_AUTHOR_ID`에 Sentry 봇의 사용자 ID를 지정한다. 세 설정을 비우면 기존 작업 채널과 웹훅만 사용한다
Discord Developer Portal에서 [Message Content Intent](https://docs.discord.com/developers/events/gateway#message-content-intent)을 활성화하고 지정한 채널에서 봇에 읽기, 공개 스레드 생성, 스레드 전송 권한을 부여한다

등록된 서버와 채널에 지정한 봇이 올리는 새 메시지 중 `https://<SENTRY_ORG>.sentry.io/issues/<숫자>` 링크가 있는 카드만 처리한다
채널과 카드의 환경이 서로 다르거나 알 수 없는 환경 값이 있으면 무시한다. 환경 필드가 없으면 채널 설정을 따른다
일반 메시지, 다른 봇과 웹훅 메시지는 무시한다
과거 메시지는 일괄 처리하지 않고 한 메시지는 한 번만 처리한다
알림 채널을 추가해도 일반 명령과 저장소 접근 권한은 늘어나지 않는다

운영 채널에서는 환경 필드가 `user-testflight-alpha` 또는 `care-testflight-alpha`인 TestFlight 알림도 받는다
두 TestFlight 앱은 알파 서버에 연결하므로 alpha Grafana 알림과 HTTP 집계를 사용한다
같은 환경 이름과 이슈 번호는 첫 알림 스레드에 모으고 Discord 수신 횟수를 갱신한다. user와 care는 구분한다.
첫 분석 실패와 자동 조사 보류 건은 약 2분 후, 다시 약 10분 후 점검한다. 반복 수신 때도 직전 확인에서 1분 이상 지났으면 점검할 수 있다.
첫 분석 실패는 최대 두 번 다시 시도한다. 자동 조사 보류 시에는 근거가 바뀌거나 일시 장애가 해소된 경우에만 최대 두 번 코드를 다시 조사한다.
중단·발행 완료·발행 여부 미확인 건은 재발행하지 않는다. SQLite에 기록하므로 재시작해도 유지된다.
재시작 직후에는 최근 1시간 내에 갱신된 현재 스레드 중 첫 분석 또는 발행 전 자동 조회가 도중에 끊긴 건을 다시 확인한다. 동일한 이슈와 환경의 최신 이벤트를 조회하며, 기존 재시도 횟수 제한을 유지한다. 명시적 변경 명령을 재실행하지 않으며 발행이 시작된 작업에는 이 복구 절차를 적용하지 않는다.
재발하면 같은 채널의 잠기지 않은 보관 스레드를 다시 연다. 스레드에 접근할 수 없거나 HTTP 상태가 바뀌면 새 스레드에서 다시 분석한다.
최근 24시간 안의 대체 스레드는 읽기 전용이다. 같은 채널과 이슈, 환경이 확인되면 이전 스레드의 PR과 CI를 조회할 수 있다. 발행 직전과 GitHub 변경 단계마다 최신 스레드인지 확인한다.
구버전에서 분석이 누락되거나 원인 미확인으로 보류된 알림은 같은 알림이 다시 도착하면 한 번 읽기 전용으로 재분석한다.
스레드에 수신 사실, Grafana 활성 알림과 최근 1시간 HTTP 집계, AI 분석 결과나 실패 사유를 차례로 남긴다
정식 운영 카드는 운영 Grafana 알림과 prod HTTP 집계만 사용한다. 지표를 읽지 못하면 카드의 정보만 분석한다
AI 분석은 두 건씩 진행하며 대기 중인 알림도 자동으로 처리한다
오류 유형과 확인된 상태, 환경 등 정해진 항목만 추출하고 원본 메시지, 요청 본문, 계정 정보와 이슈 링크는 모델에 전달하지 않는다
로그인 요청과 HTTP 400, 오류 코드 4053이 함께 확인될 때만 비밀번호 불일치로 분류한다

### Sentry 분석에서 Draft PR까지

[알림 처리 설계도와 기존 알파 서버의 배포·비용](./sentry-architecture.html)를 내려받아 브라우저에서 열 수 있다.

`DISCORD_SENTRY_DRAFT_REPOS='{"app":"example/Front","backend":"example/Server"}'`처럼 Sentry 프로젝트 이름을 저장소에 연결한다
기본값은 빈 객체다. 등록된 프로젝트는 첫 알림 분석 후 같은 스레드에서 자동으로 코드 확인과 Draft PR 발행을 진행한다
Sentry API로 조직, 미해결 이슈, 프로젝트, 환경을 대조한다. 대상은 GitHub 앱 설치 목록과 `TASK_REPOSITORIES`에 모두 있는 보관되지 않은 저장소로 제한한다
해당 프로필의 기준 브랜치와 경로를 사용한다. Discord 본문이나 모델이 저장소와 브랜치를 바꿀 수 없다

연결된 프로젝트의 첫 분석은 Grafana와 Sentry 상세 이벤트를 병렬 조회한다. 상세 조회 실패 시 카드로 분석하고 발행 전에는 반드시 다시 검증한다.
발행 매핑이 없어도 `SENTRY_READ_TOKEN`과 `SENTRY_PROJECT`가 있으면 해당 프로젝트에 한해 상세 이벤트를 조회한다.
[Sentry 이슈](https://docs.sentry.io/api/events/retrieve-an-issue/)와 [최신 이벤트](https://docs.sentry.io/api/events/retrieve-an-issue-event/)는 카드의 환경으로 제한한다. 상세 응답에 프로젝트 ID가 없으면 [이벤트 목록](https://docs.sentry.io/api/events/list-an-issues-events/)에서 동일 이벤트 ID를 확인한다.
공통 Axios 예외는 앱 API 제목과 표준 요청 컨텍스트도 확인한다. 직전 HTTP 기록은 후보로만 표시한다.
모델에는 HTTP 메서드, 정적 경로, 상태, 숫자 오류 코드, 앱 버전과 빌드, 앱 스택의 파일명과 줄 번호 최대 네 개를 전달한다.
경로에서 쿼리와 호스트를 제거하고 `sentry-details.js`의 등록 목록에 없는 구간을 `:id`로 바꾼다. 새 정적 경로는 목록에 추가한다.
프론트의 `contexts.api.responseCode`와 기존 이벤트의 `responseBody.code` 중 3~6자리 숫자만 사용한다. 본문과 오류 메시지를 복사하지 않는다.

로그인 POST 경로와 HTTP 400이 함께 확인되면 서버 명세에 따라 4052는 계정 조회 실패, 4053은 비밀번호 불일치, 4351은 사용할 수 없는 백오피스 계정으로 구분한다.
이 세 가지 응답은 첫 알림에서 모델 호출 없이 설명한다. 로그인 거절만으로 PR을 만들지 않는다.
첫 분석과 영향 범위 조회 시 동일 프로젝트·이슈·환경의 24시간 이벤트를 최대 100건 조회한다. 1시간 건수, 기록된 사용자 ID 수와 버전별 건수를 표시한다. 집계에 원문과 사용자 식별자를 저장하지 않는다.
최근 24시간이 비어 있고 마지막 발생이 14일 이내이면 마지막 발생을 포함한 24시간을 별도 조회한다. 이슈 누적과 기간별 집계에는 다른 응답 코드가 섞일 수 있다. 일부 조회, 조회 실패와 0건을 구분한다.

#### 로그인 회귀 테스트 전용 요청

SAFORI-Front의 사용자 앱에서 `POST /v1/api/auth/sign-in` 거절을 확인하면 첫 알림 및 수정 제안에서 Front·Server 기준 커밋과 관련 파일의 변경 이력을 대조한다. 실제 배포본의 버전은 별도 근거가 필요하다.
`login-contract.js`는 검토한 경로와 Git blob을 이미 조회한 트리에 대조한다. 허용 범위 밖 본문을 가져오지 않는다. 파일이 바뀌면 해당 근거는 미확인으로 표시하고, 새 구현을 검토한 뒤에만 기준을 갱신한다.
작성자가 원문에 답장하거나 현재 스레드에서 `@SAFORI AI 테스트 전용 Draft PR 올려줘`라고 직접 요청하면 400·4052의 테스트 누락 여부를 다시 확인한다.
기존 Sentry 운영자는 같은 스레드에서 본인이 `@SAFORI AI 수정 제안해줘`로 확인한 고정 테스트만 15분 안에 위 명령으로 재시도할 수 있다. 제안 시점의 사용자별 최신 대화, 작업 버전, 이슈와 발생 시각, 두 저장소 기준 커밋과 패치를 재확인한다. 다른 사용자의 제안이나 중단·만료·변경된 제안은 사용할 수 없다. 운영자의 추가 지시를 코드로 반영하지 않는다.
등록된 dev 테스트 원본과 검토한 앱 화면·요청·서버 조회 처리, 이슈 및 기준 커밋이 일치할 때만 `login-fail-reason.test.tsx` 한 파일에 400 안내·계정 정보 비노출 검증을 추가한다. 기존 401 검증은 유지한다. 일반 수정 및 자동 발행 경로에서는 이 테스트를 단독 발행하지 않는다.
이미 연결된 PR이 있으면 링크를 반환한다. 테스트 전용 PR에는 후속 구현 변경을 추가하지 않는다.

서버의 `SecurityAccessApiController.signIn`과 `ErrorStatus`가 바뀌면 `sentry-query.js`의 분류와 테스트도 확인한다.
다른 경로의 같은 코드, HTTP 후보와 400 단독으로는 로그인 거절로 분류하지 않는다.

#### 일반 오류 조사와 구현 수정

같은 접두어의 Front와 Server가 모두 매핑되어 있으면 다른 쪽의 요청 형식과 검증 조건을 먼저 읽는다.
상대편이 발행 매핑에 없더라도 설치 목록에 공개·비보관으로 확인되고 `TASK_REPOSITORIES` 프로필에 있으면 그 프로필의 기준 브랜치와 허용 경로만 읽는다.
일시적인 GitHub 조회 실패는 한 번 더 시도한다. 권한 거절이나 조회 한도에는 즉시 재시도하지 않는다. 한쪽이 실패해도 확인한 쪽의 근거와 실패 단계를 따로 알린다.
예를 들어 `SAFORI-Front`와 `SAFORI-Server`가 한 쌍이다. 대상 저장소만 변경하고 연관 저장소의 기준 커밋이 바뀌면 발행을 보류한다.
등록된 작성자와 운영자는 `@SAFORI AI 수정 제안해줘`로 기존 PR과 별개로 읽기 전용 조사를 요청할 수 있다.
읽기 전용 조사에서 소스를 확보한 뒤 최종 답변 형식을 해석할 수 없으면 같은 커밋과 자료로 평문을 한 번만 다시 요청한다. 추가 조회와 쓰기는 허용하지 않는다.
Sentry 조사에서 같은 조회를 재차 요청하면 읽은 소스만으로 답변을 마무리한다. 알려진 로그인 거절에서 연관 서버의 허용 목록에 로그인 처리 파일과 오류 정의가 없고 공통 응답 파일이 있으면 해당 파일을 직접 읽어 조사 범위를 표시한다. 이때 연관 서버 탐색에 모델을 호출하지 않는다.
서버 요약을 복구하지 못해도 로그인 오류 정의가 실제로 명세와 일치한 경우 그 사실을 알린다. 소스 조회 범위에는 민감정보 필터와 크기 제한으로 제외한 파일 수를 구분해 표시한다.
근거가 부족하면 확인한 파일 수와 추가 질문을 안내하고 관측 개선은 별도 PR로 제안만 한다.

일반 구현 수정은 실제로 읽은 구현 파일에서 원문이 한 곳에만 일치하고 별도 회귀 테스트 파일이 추가되는 경우에만 발행한다
수정 근거가 부족하거나 이슈가 해결됐거나 기준 브랜치가 달라지면 발행을 보류한다
테스트는 Draft PR을 연 뒤 대상 저장소의 PR CI에서 실행한다. PR 본문에 사전 테스트 통과로 표시하지 않는다
이 설정은 일반 작업의 `PUBLISH_DRAFT`, 서버 장애의 `AUTO_FIX`, 사용자 권한을 변경하지 않는다
스레드에는 코드 원문과 패치를 제외한 조사 요약, 진행 상태와 PR 링크를 남긴다. 병합과 배포는 하지 않는다

첫 알림 스레드에서 `@SAFORI AI 이 오류는 어떻게 재현해?`처럼 매번 직접 멘션해서 질문할 수 있다
채널 본문에서 알림 원문에 답장하며 멘션해도 같은 스레드로 연결한다. 단일 알림으로 특정되지 않으면 최근 24시간 내의 후보 스레드를 보여 준다. 대상이 생략된 본문 질문은 읽기 전용이다.
반복 수신된 카드에 답장하면 원문의 발신자·채널·이슈·환경·상태를 확인하고 기존 스레드에서 조회한다. 변경 요청은 해당 스레드나 최초 알림에서만 받는다.
작업 채널과 알림 채널을 같은 곳으로 설정하면 알림 카드 답장과 해당 스레드에서만 알림 질문으로 처리한다. 나머지 멘션은 일반 작업으로 처리한다.
후속 오류 질문은 Sentry와 해당 환경의 지표를 다시 조회하고 같은 작성자의 최근 대화 네 번을 참고한다. 직전과 같은 지표는 표시를 줄이고, 상세 조회를 요청하면 다시 표시한다. `최근 30분`처럼 기간을 지정하면 Tempo에 적용한다.
`PR 없이 분석만 해줘`는 예약된 자동 변경을 취소하고 읽기만 한다. `Sentry 빼고 코드 분석해줘`는 기존에 검증한 이벤트가 남아 있을 때만 해당 저장소를 읽는다.
`각 repo 접근 권한 있어?`는 파일 목록 읽기와 [GitHub App 설치에 승인된 권한](https://docs.github.com/en/rest/apps/apps#get-a-repository-installation-for-the-authenticated-app)을 별도로 확인한다. 대상의 코드 쓰기·PR 쓰기·Checks 읽기 권한을 안내하며 실제 쓰기는 시도하지 않는다.
`CI 결과 확인해줘`는 저장한 PR 커밋의 검사 결과를 조회한다. 발행 여부가 미확정이면 자동 확인 종료 후에도 같은 브랜치와 커밋에 일치하는 기존 Draft PR을 찾는다.
자동 보고와 수동 조회 모두 검사 후 GitHub에서 PR 번호·저장소·봇 작성자·브랜치·현재 커밋을 대조한다. 다른 커밋의 검사 결과는 표시하지 않는다. 테스트 전용 PR은 인증 동작 변경이나 복구로 간주하지 않는다.
Checks 읽기 범위에서 GitHub Actions 작업 결과와 주석을 구분한다. 주석은 최대 4개 작업에서 각 100건까지 집계한다. 원문은 공개하지 않으며 일부 조회 시 누락 가능성을 알린다. Front의 Android E2E가 검사 목록에 없으면 실행 여부를 확정하지 않는다.
Actions 읽기 권한이 있으면 Front의 해당 커밋에서 완료된 두 작업의 로그를 확인한다. Jest 통과 수와 Expo Doctor 항목만 출력한다. 검토한 CI 파일의 Git blob이 같을 때만 실패 허용 설정을 설명한다. 로그가 만료되거나 호스트가 다르면 조회 실패로 표시한다. E2E의 현재 활성 여부와 개별 실행 결과를 구분한다. Server는 알림 이전 develop 브랜치의 성공한 배포 기록을 조회한다. 수동 배포나 개별 요청 처리 인스턴스까지 보장하지 않는다.
로그인 거절 이슈는 최근 24시간과 필요 시 마지막 발생 시점까지의 24시간을 분리한다. 한 구간의 전체 목록이 1~10건일 때만 상세 응답을 한 번 더 조회해 이벤트별 API·메서드·상태·오류 코드를 대조한다. 누적 이슈 건수를 같은 코드의 건수로 간주하지 않는다. 로그인 필드의 존재 여부와 알파 주소 설정만 확인하며 입력값을 읽거나 저장하지 않는다.
`SENTRY_REPORT_CHECKS`는 Sentry PR 자동 결과 알림을 제어한다. 생략하면 `REPORT_CHECKS`를 따르고 둘 다 생략하면 켜진다. Checks 읽기 권한이 필요하다.
`REPORT_CHECKS=false`이고 Sentry 개별 설정을 생략한 경우 작성자나 운영자가 현재 스레드에서 `@SAFORI AI CI 끝나면 알려줘`로 이 PR의 현재 커밋에 한해서만 보고를 신청할 수 있다. `SENTRY_REPORT_CHECKS=false`이면 이전 구독을 포함해 자동 보고를 중단하고 명시적인 조회 요청에만 현재 상태를 답한다.
발행 응답이 유실되면 기존 PR을 최대 네 번 조회한다. CI는 1분 간격으로 시작해 5분 간격으로 늘리며 최대 17회 확인한다. 변경된 커밋에는 이전 결과를 전달하지 않는다. 진행 상황은 한 번 알린 뒤 완료 또는 자동 확인 종료 시 다시 알린다. 검사 미등록과 결과 일부 조회, 건너뜀, 중립, 실패를 구분한다. 조회 시점에 해당 커밋에 등록된 GitHub Checks만 집계한다.
기존 스레드는 수신 이력과 첫 알림을 확인하고, 분석 결과가 저장되기 전에 만들어졌다면 첫 알림 요약부터 시작한다
등록 운영자는 같은 스레드에서 `@SAFORI AI Draft PR 생성해 줘`로 자동 처리를 재시도하거나 `@SAFORI AI 중단`으로 발행 전에 중단할 수 있다
기존 PR이 있으면 링크를 돌려준다. 추가 변경 지시를 전달할 수 있는 사람은 등록된 작성자뿐이다

### 배포와 기기 검증 기록 갱신

이력은 `bot/verification-records.json`에서 읽는다. 검토한 기록을 키별 한 건으로 유지하고 봇 배포 시 함께 포함한다. 시간과 대상이 일치하지 않거나 중복되면 결과를 재사용하지 않는다. API 토큰, 로그인 값, Maestro 원본, Expo 원문은 커밋하지 않는다.

사용자 TestFlight 알파는 Front의 `npm run update:testflight` 경로를 사용한다. 발행할 때는 `-- --publish <현재 채널 업데이트 UUID>`를 붙인다. 발행 도구가 새 번들의 SHA와 EAS 배포 기록을 대조한 뒤 `.expo/ota/<업데이트 ID>.json`에 결과를 저장한다. Sentry의 `safori_ota`와 `ota_updates`에서 채널·런타임·업데이트 ID가 모두 맞으면 앱이 보고한 커밋을 표시한다. 검토된 Expo 커밋과 다르면 두 값을 확정하지 않는다.

`이번 OTA 커밋과 iPhone 검증 결과는?`은 최근 검토한 배포와 그 배포에 연결된 기기 시험을 보여준다. `ios-login`은 같은 키·전체 커밋·업데이트 ID·런타임을 사용한다. 화면에서 통과한 경우에만 `scenarios`에 `absent`, `wrong`, `ok`를 기록한다. `sentryMatch`는 실제 앱의 커밋과 배포 기록 대조 여부다. API 단독 시험은 화면 통과 횟수에 포함하지 않는다. 새 검토 자료는 봇 이미지 갱신 후 반영된다.

- iOS는 실행된 OTA ID와 런타임을 함께 대조한다. `node bot/scripts/record-ota.mjs <Front 체크아웃> <EAS 업데이트 JSON>`으로 검증한다. 배포 전에 변경을 커밋하고 Git 정보가 보존되는 환경에서 발행한다. EAS가 커밋을 제공하고 작업 트리가 깨끗했다고 명시하며 로컬에 해당 객체가 존재할 때만 연결한다. 앱 내장 번들 및 나중에 발행된 OTA 기록은 제외한다.
- Android는 검증한 Front 커밋으로 빌드한 전용 개발 APK와 격리한 에뮬레이터를 사용한다. 알파 API 접속과 QA 계정 상태를 먼저 확인한다. Maestro 환경변수 `MAESTRO_QA_USERNAME`, `MAESTRO_QA_PASSWORD`, `MAESTRO_QA_EXPECT`를 실행별로 주입해 `maestro test bot/scripts/login-alpha.yaml --udid <전용 기기>`를 실행한다. 미등록 아이디와 잘못된 비밀번호는 각각 `reject`, 정상 로그인은 `home`이다. 두 실패 화면만으로 API 코드를 판정할 수 없으므로 API와 입력 조건을 따로 대조한다.
- `node bot/scripts/record-login.mjs <Front 전체 SHA> <APK> <미등록 commands.json> <오입력 commands.json> <정상 commands.json>`으로 필수 화면 검증이 모두 실행됐는지 확인한다. 커밋과 APK의 출처, 실행 기기 및 계정의 대응 관계는 등록 전 직접 확인한다. 이 기록은 별도 기기 시험이며 GitHub E2E 작업을 활성화하거나 실행하지 않는다.
알림 대화는 30일간 사용하지 않으면 정리한다
저장소를 다루는 기존 작업은 실제 수행하는 조회, 수정, 검증, 발행 단계를 해당 작업 스레드에 알린다

실제 모델 경로 점검은 저장소 루트에서 `node bot/scripts/channel-smoke.js --model`로 실행한다. 로컬 Codex 로그인과 구독 사용량을 쓰며 가상 필드 불일치 사례만 전달한다. Discord 전송과 저장소 변경은 메모리 안에서만 처리한다.
`node bot/scripts/channel-smoke.js --model --dialogue`는 로그인 4052 예시로 11번 질문한다. 원문 답장, 권한 조회, 소스 대조, 발행 보류 사유, CI 상태와 반복 카드 답장을 확인한다. 마지막에 `--partial-only`를 붙이면 Front 조회가 404인 경우의 두 질문만 실행한다. 가상 저장소의 조회 성공은 실제 GitHub App의 접근 권한과 별개다.

### 웹훅과 외부 점검

- `ALERT_PORT`를 설정하면 봇 준비 후 기본적으로 루프백에서만 수신한다. Docker 내부의 터널에서 접근하려면 전용 네트워크에서만 `ALERT_HOST=0.0.0.0`을 지정하고 호스트 포트를 게시하지 않는다. TLS 프록시를 앞에 두고 아래 두 POST 경로만 전달한다. 본문은 512 KB까지 허용한다. 원본 본문을 로그에 남기지 않는다.
- `/sentry`는 Issue Alert의 `data.event`에서 `event_id`, `environment`, `tags.endpoint`, `tags.http_status`를 읽는다. [Sentry-Hook-Signature](https://docs.sentry.io/integrations/integration-platform/webhooks/)를 `SENTRY_SECRET`으로 검사한다.
- Sentry 내부 통합의 Client Secret을 `SENTRY_SECRET`에, 대상 프로젝트의 숫자 ID를 `SENTRY_PROJECT_ID`에 넣는다. 외부 인터페이스에서 Sentry를 수신할 때 프로젝트 ID는 필수다. 통합의 Webhook URL에 HTTPS 수신 주소와 `/sentry` 경로를 등록하고 Alert Rule Action을 활성화한다. 해당 프로젝트의 개발 환경에만 이 통합을 Issue Alert 액션으로 추가한다.
- [Issue Alert](https://docs.sentry.io/integrations/integration-platform/webhooks/issue-alerts/)의 `event_alert` 리소스와 `triggered` 액션만 처리한다. 서명이 틀리면 401, 서명은 맞지만 다른 프로젝트나 이벤트면 204, 처리한 요청은 202로 응답한다. 환경·경로·상태 필터를 통과하지 않은 이벤트와 재전송은 202여도 새 스레드를 만들지 않는다. 웹훅만 사용할 때는 `SENTRY_READ_TOKEN`을 비워 둔다.
- `/grafana`는 각 alert의 fingerprint, startsAt, status, labels(env, route, severity)를 사용한다. [Grafana HMAC 서명](https://grafana.com/docs/grafana/latest/alerting/configure-notifications/manage-contact-points/integrations/webhook-notifier/)에 `GRAFANA_SECRET`, 서명 헤더 `X-Grafana-Alerting-Signature`, 시각 헤더 `X-Grafana-Timestamp`를 지정한다. 오류율 임계값은 Grafana에서 설정한다.
- 환경별로 봇·채널·저장소·DB를 분리한다. `ALERT_ENVIRONMENTS`에 수신할 환경명만 열거하고, `ALERT_ROUTES`에 실제 endpoint나 route를 정제된 라우트 이름으로 매핑한다. 같은 환경·라우트의 열린 장애는 한 스레드로 묶는다. Grafana의 resolved 신호와 담당자의 종료 지시가 필요하다.
- `LOKI_URL`은 query_range 전체 주소, `LOKI_SELECTOR`는 고정 스트림 선택자, `LOKI_AUTH`는 읽기 전용 Authorization 값이다. 이벤트의 `labels.trace_id` 또는 `contexts.api.trace_id`로 10분 내 로그를 조회한다. 스트림 라벨 `deployment_environment`와 `service_version`(40자리 Git SHA), JSON 로그의 `trace_id`, `route`(매핑 후 이름), `status`, `stacktrace`가 필요하다. 일치한 Java 프레임과 SHA만 모델로 보낸다. 실제 앱과 서버에서 이 필드를 수집하도록 설정해야 한다.
- `AUTO_FIX=false`가 기본이며 자동 수정은 근거가 있을 때만 수행한다
  새 회귀 테스트로 배포본과 기준 커밋에서 실패를 재현하고 수정 후 전체 테스트를 검증한다
  `AUTO_FIX=true`일 때 배포 SHA와 예외 위치가 모두 확인된 장애만 자동으로 수정을 시도한다
  복구 신호가 오거나 근거가 바뀌면 발행을 중단한다
  검증에 성공하고 전역 및 저장소 발행 설정이 켜져 있으면 봇이 Draft PR을 만든다
- 별도 호스트에서 `node --env-file=.probe.env probe.js`를 실행한다. 이 프로세스에는 `PROBE_URL`, `PROBE_RECEIVER`(수신기의 /grafana HTTPS URL), `GRAFANA_SECRET`, `ALERT_ENV`, 예비 알림용 `PAGE_WEBHOOK`만 제공한다. 봇의 라우트 매핑에 `"health":"health"`를 포함한다. 30초마다 점검하고 3회 연속 실패면 봇과 독립적으로 예비 알림을 전송한다. 20회 연속 성공 후 복구 신호를 보낸다. 봇에도 `PAGE_WEBHOOK`을 설정하면 P1 미인수 5분 후 재호출한다. 단일 지점 점검이므로 운영 전 다중 지점 확인이 필요하다.

## 검증과 제한

루트에서 `npm ci && npm test`로 기존 QA와 봇 테스트를 함께 실행한다. 봇 폴더의 `npm test`는 봇만 검사한다. 테스트는 임시 SQLite, 로컬 HTTP, 모의 모델과 GitHub를 사용한다. 실제 Discord·모델·GitHub App 연결, 서버 언어별 검증 이미지와 미러 동기화, 운영 관찰은 별도다. 재시작 시 진행 중이던 작업은 자동 재발행하지 않고 인계한다. 메모리 대기열은 재시작 시 소실될 수 있다. 아직 분산 작업 큐, 다중 인스턴스, 자동 요금 제한은 제공하지 않는다.

## 조직 내 여러 저장소 연결

`TASK_ORG`가 있으면 해당 조직에서 앱이 접근할 수 있는 저장소 목록을 5분간 캐시한다
`PUBLIC_REPOS_ONLY=true`면 공개 저장소만 조회한다
앱을 연결하지 않고 공개 저장소를 읽을 때 이 설정이 필요하며 익명 API 요청 한도가 적용된다
비공개 저장소는 앱 설치와 `PUBLIC_REPOS_ONLY=false`가 모두 필요하다
`TASK_PROFILE_ONLY=true`면 앱이 접근할 수 있는 저장소 중 `TASK_REPOSITORIES`에 등록한 대상만 선택할 수 있다
이때 프로필 이름은 GitHub에 표시된 소유 조직과 저장소 이름의 대소문자까지 일치해야 한다

- `example-api PR 42 검토해 줘` 또는 GitHub 링크로 스레드 대상을 지정한다
  대상이 없으면 봇이 다시 묻는다
  저장소를 바꾸려면 새 스레드를 시작한다
- 비공개 저장소는 기본적으로 봇을 초대한 비공개 스레드에서 조회한다
  공개 스레드에서 조회를 허용할 저장소는 해당 프로필의 `publicThreadReadChannel`에 `DISCORD_CHANNEL_ID`와 같은 채널 ID를 문자열로 지정한다
  `DISCORD_USERS`에 등록한 사용자가 해당 채널에서 봇을 멘션하면 자동으로 만든 공개 스레드와 기존 공개 스레드에서 파일 조회와 PR 검토를 요청할 수 있다
  공개 스레드에서는 비공개 저장소의 코드 변경과 PR 발행을 허용하지 않는다
  답변은 상위 채널을 볼 수 있는 모든 멤버에게 공개되므로 채널의 열람 범위를 확인한다
- 아래 설정에서는 장애를 `example/api`로만 전달한다. 별칭은 충돌하지 않는 명칭으로 정한다. 기본 브랜치는 GitHub의 기본값이고, `base`로 변경할 수 있다. 조회할 수 있는 파일은 허용된 경로와 형식으로 제한한다.

```dotenv
TASK_ORG=example
INCIDENT_REPOSITORY=example/api
TASK_REPOSITORIES='{"example/api":{"aliases":["백엔드"],"base":"develop","paths":["src/main/java/","src/test/java/"],"publish":false}}'
```

저장소별로 신뢰하는 로컬 bare 경로 `mirror`와 고정 Docker 이미지 ID `image`를 모두 설정해야 변경을 검증할 수 있다. 발행에는 GitHub App, 전역 `PUBLISH_DRAFT=true`, 저장소별 `publish=true`까지 필요하다. 보관된 저장소는 검증과 발행을 비활성화한다. 조직 설치만으로 임의 저장소의 코드를 실행하지 않는다.

### 아웃바운드 모니터링

지정한 채널과 스레드에서 봇을 멘션하고 단순 상태나 알림 요약을 요청하면 Grafana와 Sentry를 바로 조회한다
두 서비스를 함께 요청하면 각 API를 동시에 읽고 한쪽이 실패해도 다른 쪽 결과를 표시한다
활성 알림과 Sentry 오류 이벤트 조회는 `ALERT_ENVIRONMENTS`와 `ALERT_ROUTES`에 등록한 환경과 경로로 한정한다. 작업 채널의 `Sentry 400 오류 몇 건?`, `Sentry 4xx 통계`는 최근 5분 최대 100건에서 명시한 상태를 집계한다. 기본 조회와 자동 장애 감지는 5xx와 네트워크 오류 기준을 유지한다.
수동 조회로 장애를 생성하거나 복구 처리하지 않는다

| 서비스 | API 조회용 설정 | Discord에 표시하는 내용 |
| --- | --- | --- |
| Grafana | `GRAFANA_URL`, `GRAFANA_READ_TOKEN` | 활성 알림을 P1부터 건수순으로 최대 10개 항목까지 표시 |
| Grafana Tempo | Grafana 설정과 `MONITOR_SERVICE`, `ALERT_ENV`, `ALERT_ENVIRONMENTS` | 서버 요청의 HTTP 상태 코드별 건수와 5xx 비율 |
| Sentry | `SENTRY_ORG`, `SENTRY_PROJECT`, `SENTRY_READ_TOKEN` | 최근 5분의 [프로젝트 오류 이벤트](https://docs.sentry.io/api/events/list-a-projects-error-events/) 최대 100건에서 HTTP 5xx와 네트워크 오류를 선별하고 건수순으로 최대 10개 항목까지 표시 |

`GRAFANA_SECRET`과 `SENTRY_SECRET`은 수신한 웹훅의 서명을 검사할 때 사용한다
Sentry 웹훅을 사용하고 `SENTRY_READ_TOKEN`이 비어 있으면 최근 24시간 동안 봇에 기록된 Sentry 알림 건수를 표시한다
서명이나 수신 조건을 통과하지 못한 알림은 집계에 포함되지 않으며 같은 이벤트는 한 번만 센다
기록이 0건이어도 서비스에 오류가 없다는 뜻은 아니다
[Grafana 서비스 계정](https://grafana.com/docs/grafana/latest/administration/service-accounts/)과 [Sentry 내부 통합](https://docs.sentry.io/api/guides/create-auth-token/)의 읽기 토큰을 서버 설정에 넣고 봇을 다시 시작한다
조회 성공은 해당 API가 응답했다는 뜻이며 대시보드나 원본 로그에 대한 권한은 별도로 확인한다
Discord에는 경로 별칭과 집계만 보내고 오류 본문이나 사용자 정보, 추적 ID는 보내지 않는다

#### HTTP 상태 집계

지정한 채널과 스레드의 모든 멤버가 실제 봇 멘션으로 조회할 수 있다
기간은 현재 시각부터 거슬러 1분에서 24시간까지 지정할 수 있고 생략하면 최근 24시간으로 집계한다
같은 기간을 연이어 요청하면 최대 60초 동안 직전 결과를 사용하고 조회 기준 시각을 KST로 표시한다

[Grafana Tempo의 TraceQL 집계](https://grafana.com/docs/tempo/latest/traceql/metrics-queries/)에는 데이터 소스 목록과 Tempo 쿼리를 읽을 수 있는 서비스 계정이 필요하다
Tempo 데이터 소스가 여러 개면 `TEMPO_UID`로 하나를 지정한다
`ALERT_ENV`가 `ALERT_ENVIRONMENTS`에 포함되어야 하며 `MONITOR_SERVICE`와 해당 환경의 모든 서버 경로를 합산한다
질문으로 서비스나 환경, 집계식을 바꿀 수 없고 원본 URL이나 사용자 정보는 조회 결과에 포함하지 않는다

수집된 서버 요청 중 상태 코드가 확인된 건수를 분모로 하고 500부터 599까지의 건수를 분자로 사용한다
상태 코드가 없거나 서로 다른 값이 기록된 요청은 제외하고 별도로 건수를 표시한다
조회가 일부만 끝났거나 상태를 확인한 요청이 없으면 비율을 표시하지 않는다
추적 수집 범위와 샘플링 설정에 따라 실제 전체 트래픽과 차이가 날 수 있다

운영자 ID와 `ALERT_ENV`, `INCIDENT_REPOSITORY`를 지정해 자동 장애 수신을 구성하면 60초마다 HTTPS로 조회한다
환경과 경로는 웹훅과 같은 기준으로 선별한다

- Sentry는 `SENTRY_ORG`, `SENTRY_PROJECT`, `SENTRY_READ_TOKEN`(내부 통합의 Project Read)을 사용한다. 최근 5분, 최대 100개 오류의 환경·라우트·상태 태그를 확인한다. 같은 이벤트 ID는 재처리하지 않는다.
- Grafana Cloud는 `GRAFANA_URL=https://<stack>.grafana.net`과 `GRAFANA_READ_TOKEN`(알림 및 데이터 소스 조회 가능한 서비스 계정)을 쓴다. Grafana 관리 활성 알림만 읽는다. Asserts 알림은 `MONITOR_SERVICE`와 service, asserts_env, asserts_request_context 매핑이 일치해야 한다. 알림이 목록에서 사라져도 자동 복구로 간주하지 않는다. 복구 확인이 필요하면 서명된 웹훅을 병행한다.
- Loki가 여러 개면 `LOKI_UID`를 지정한다. `LOKI_SELECTOR`는 해당 환경과 서비스로 제한한다. OTel 속성에 trace_id가 있으면 `LOKI_TRACE_LABEL=true`를 사용한다. 정확한 추적 ID·배포 SHA·라우트·HTTP 5xx·Java 예외 프레임이 모두 일치해야 수정 근거로 쓴다.

### 실행 컨테이너

`Dockerfile.runtime`은 bot 디렉터리에서 빌드한다. 빌드 컨텍스트에는 package*.json과 런타임 *.js만 포함한다. `/config/bot.env`는 읽기 전용, `/state`는 UID 1000 전용 영속 볼륨으로 지정하고 `TASK_DB=/state/tasks.sqlite`와 `/state/codex` 디렉터리를 준비한다. Codex는 동일한 사용자와 볼륨으로 직접 로그인한다. Docker 소켓과 호스트 자격 증명은 마운트하지 않는다. 별도 검증기를 준비하지 않은 컨테이너는 조회와 분석만 수행한다. Discord 연결은 동시에 한 곳에서만 실행한다.

Java 17 검증 이미지는 신뢰할 수 있는 Gradle 8.11.1 서버의 build.gradle, settings.gradle만 있는 별도 디렉터리를 컨텍스트로 사용해 `docker build -f bot/Dockerfile.gradle <경로>`로 빌드한다. 의존성을 바꾸면 이미지를 다시 준비하고 테스트를 실행한 뒤 이미지 ID를 갱신한다.

### GitHub Actions로 alpha 배포

[`Discord 봇 검증 및 alpha 배포`](../.github/workflows/deploy-discord-bot.yml)는 `feat/14-discord-tasks`에 푸시할 때마다 전체 테스트와 Linux x86_64 이미지 빌드를 실행한다
검증은 외부 접속이 차단된 Docker 네트워크에서 임시 봇의 교체와 시작 실패 시 복구까지 확인한다
AWS 권한과 Discord 토큰은 필요 없다
워크플로가 기본 브랜치에 들어가면 Actions의 `Run workflow`에서 `main` 또는 `feat/14-discord-tasks`를 선택해 수동으로 실행할 수 있다
`main` 푸시와 외부 PR에서는 봇 배포가 자동으로 실행되지 않는다

배포를 사용하려면 다음 순서로 설정한다

1. 서울 리전에 태그를 덮어쓸 수 없는 ECR 저장소 `safori-qa-discord-bot`과 [SSM 명령 문서](deploy/alpha.ssm.yml) `SaforiQaDeployBotAlpha`를 만든다
2. alpha 인스턴스에 Docker, Python 3, AWS CLI, `flock`, SSM Agent `3.3.2746.0` 이상과 해당 ECR 저장소의 이미지 읽기 권한을 준비한다
3. 실행 중인 `safori-ai`의 사용자 `1000:1000`, 읽기 전용 루트 파일시스템과 `unless-stopped` 재시작 정책을 확인한다
   네트워크는 `safori-*` 한 개 또는 `safori-blue`와 `safori-green` 두 개를 함께 사용한다
   호스트에 포트를 공개하지 않고 `/config`와 `/etc/ssl/certs/ca-certificates.crt`는 읽기 전용, `/state`는 읽기와 쓰기가 가능한 바인드 마운트로 사용한다
   `HOME=/tmp`에는 쓰기 가능한 컨테이너 전용 tmpfs를 연결한다
   설정은 `/config/bot.env`에 두고 SQLite와 `CODEX_HOME=/state/codex`의 로그인 상태는 영속 디스크에 유지한다
4. GitHub 환경 `bot-alpha`에 배포 승인자를 지정하고 배포 브랜치를 `feat/14-discord-tasks`와 `main`으로 제한한다
   환경 시크릿 `BOT_AWS_ROLE_TO_ASSUME`에 봇 전용 역할 ARN을, `BOT_ALPHA_INSTANCE_ID`에 해당 인스턴스 ID를 등록한다
5. 역할의 OIDC 신뢰 조건은 대상 `sts.amazonaws.com`과 이 저장소의 `bot-alpha` 환경으로 제한한다
   현재 저장소의 `sub`는 `repo:safori-team@183119563/safori-qa@1441451233:environment:bot-alpha`다
   역할에는 ECR 로그인과 봇 저장소에 대한 이미지 업로드 및 `ecr:DescribeImages`, 지정한 SSM 문서와 alpha 인스턴스에 대한 `ssm:SendCommand`, 결과 조회용 `ssm:ListCommandInvocations`만 허용한다
6. 저장소 Actions 변수 `BOT_ALPHA_DEPLOY_ENABLED`를 `true`로 설정하면 검증을 통과한 커밋이 배포 승인 대상으로 올라온다
   변수를 지우거나 `false`로 설정하면 검증만 실행한다

승인 시 브랜치의 최신 커밋인지 확인하고 검증한 이미지를 ECR에 올린다
SSM 문서에 이미지 다이제스트와 `CurrentContainer=safori-ai`를 전달한다
기존 봇의 기본 네트워크와 추가 연결을 새 컨테이너에 구성한다
대상이 없거나 네트워크, 마운트, 로그인 경로가 일치하지 않으면 기존 봇을 중지하기 전에 교체를 중단한다
기존 봇을 중지해 `safori-ai-before-<Unix 시각>`으로 보관한 뒤 새 봇을 `safori-ai`로 실행한다
새 봇이 종료되거나 90초 안에 Discord 연결과 채널 확인이 끝나지 않으면 새 컨테이너를 제거하고 기존 이름과 실행 상태를 복구한다
교체에 성공하면 직전 컨테이너 하나를 보관하고 `safori-ai-before-` 뒤에 10자리 Unix 시각이 붙은 다른 종료된 백업 컨테이너만 삭제한다
교체에 실패하면 기존 백업을 모두 유지한다
정리 대상에는 이미지, 볼륨과 호스트에 저장한 설정 및 상태 파일이 포함되지 않는다

## Cloudflare 상태 조회

운영자가 봇을 멘션해 `클라우드플레어 상태 확인해 줘`라고 요청하면 모델을 거치지 않고 등록한 대상만 조회한다
메시지에 적힌 URL은 호출하지 않는다

- `CLOUDFLARE_CHECK_HOSTS`에 공개 호스트명만 쉼표로 구분해 최대 5개 등록한다. [Cloudflare DNS](https://developers.cloudflare.com/1.1.1.1/encryption/dns-over-https/make-api-requests/dns-json/)의 A 레코드 응답과 HTTPS 루트의 HEAD 상태 코드, CF-Ray 헤더 유무를 확인한다. 리디렉션은 따라가지 않는다. 루트에 페이지가 없는 서비스는 정상이어도 404를 반환할 수 있다.
- [터널 상태 조회](https://developers.cloudflare.com/api/resources/zero_trust/subresources/tunnels/subresources/cloudflared/methods/get/)가 필요하면 대상 계정의 Cloudflare Tunnel Read 권한만 부여한 API 토큰을 `CLOUDFLARE_TUNNEL_READ_TOKEN`에 저장하고 `CLOUDFLARE_ACCOUNT_ID`와 `CLOUDFLARE_TUNNEL_ID`를 지정한다. 커넥터 실행 토큰이나 개인 CLI 로그인은 사용하지 않는다. Discord에는 요약 상태만 보낸다.

### Sentry 알림 분류와 일일 보고

[Zero-Noise Sentry Agent의 실험 브랜치](https://github.com/jpark0506/zero-noise-sentry-agent/blob/feat/decision-triage/TRIAGE-PREVIEW.md)를 참고했다. 분류 결과는 설명과 통계에만 사용한다. 기존 알림, 모델 호출, PR 발행 조건은 유지한다.

```mermaid
flowchart LR
  A[Discord 수신] --> B[발신자와 환경 확인]
  B --> C[기존 스레드 처리]
  C --> D[Sentry 최근 표본과 발생 건수]
  D --> E[기능과 우선순위 분류]
  E --> F[SQLite에 30일 보관]
  F --> G[담당자가 일일 보고를 요청하면 채널별 집계]
  D --> H[기존 분석 및 PR 검토]
```

- 담당자가 알림 스레드에서 `@SAFORI AI 이 알림 분류해줘`를 보내면 같은 이슈와 환경의 최신 표본을 조회한다. 과거 알림 원문과 최신 표본은 다를 수 있다.
- 담당자가 등록된 채널이나 알림 스레드에서 `@SAFORI AI 일일 보고`를 보내면 해당 채널에서 직전 24시간 동안 받은 Discord 알림과 초기 모델 요청 횟수를 보여 준다. 정기 발송은 없다. 조회는 수신 건수에 포함하지 않는다.
- 치명적 오류, 5xx, 429, OTA 배포 후 5분 이내 발생, 최근 표본 기준 10분간 6건 이상, 긴급 연락, 계정 제한, 오류 코드나 배포본 변경 등을 우선 확인한다. 429만으로 공격을 판정하지 않는다.
- 반복 알림의 추가 조회는 스레드당 1분에 한 번, 전체 1분에 최대 30개 스레드로 제한한다. 재조회하지 못하면 같은 원인이라고 단정하지 않는다.
- 분류 표에는 수신 식별자, 채널, 이슈, 환경, 시각, 분류, 근거의 해시, 초기 모델 요청 수만 남긴다. 경로와 응답 원문은 저장하지 않는다.
- `node bot/scripts/triage-preview.mjs < events.json`으로 한 이슈와 환경의 Sentry 상세 이벤트 배열을 로컬에서 재생한다. 페이지 누락 여부를 알 수 없어 부분 표본으로 취급한다. 실제 Discord 수신 횟수나 절감액을 추산하지 않는다.
