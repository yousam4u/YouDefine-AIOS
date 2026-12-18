# YouDefine AI-OS

## 메시지 관제탑 전광판

문자·카카오톡·이메일·슬랙에 새로 온 것을 한 화면에 모아 보여 주는 전광판입니다.

![전광판 미리보기(예시 데이터)](web/preview.png)

| 채널 | 가져오는 방법 | 숫자의 뜻 |
|---|---|---|
| 이메일(Gmail) | 함수가 Gmail API로 직접 조회 | 받은편지함 안 읽은 메일 수 |
| 슬랙 | 함수가 Slack API로 직접 조회 | 최근 N시간(기본 24) 동안 남이 보낸 메시지 수 |
| 문자(SMS) | 휴대폰 자동화 앱이 `POST /tower/ingest`로 전달 → DB 저장 | 전광판에서 '확인함'을 누르기 전까지 쌓인 알림 수 |
| 카카오톡 | 위와 같음(안드로이드 알림 전달) | 위와 같음 |

> 문자와 개인 카카오톡 대화는 외부에서 읽어 오는 공식 API가 없습니다. 그래서 휴대폰이 알림을 받는 순간 관제탑으로 밀어 넣는 방식을 씁니다.

### 구성

```
web/index.html                        전광판 화면(파일 하나, 빌드 없음)
web/preview.png                       예시 데이터 화면 캡처
supabase/functions/tower/index.ts     Edge Function: 요약 조회·알림 수신·확인 처리
supabase/migrations/…_tower_messages.sql  문자·카톡 알림을 담는 표(RLS 켜짐)
supabase/config.toml                  tower 함수의 JWT 검사 끄기(자체 키로 확인)
.env.example                          넣어야 할 환경변수 목록(값 없음)
```

### API

모든 요청은 헤더 `x-tower-key`로 키를 보냅니다. 키를 주소(쿼리)에 넣는 방식은 로그에 남기 때문에 받지 않습니다.

| 요청 | 키 | 하는 일 |
|---|---|---|
| `GET /functions/v1/tower` | `TOWER_READ_KEY` | 채널별 숫자와 최근 5건을 JSON으로 돌려줌 |
| `POST /functions/v1/tower/ingest` | `TOWER_INGEST_KEY` | 알림 1건 저장. 본문 `{"source":"sms"\|"kakao", "sender", "title", "body", "received_at"}` |
| `POST /functions/v1/tower/ack` | `TOWER_READ_KEY` | 쌓인 알림을 확인함으로 표시. 본문 `{"source":"kakao"}`처럼 채널 하나만 지정 가능 |

읽기 키와 수신 키를 따로 둔 이유: 휴대폰 자동화 앱에 넣는 키가 새어도 메시지 내용을 읽을 수는 없게 하려는 것입니다.

---

## 1. 화면만 먼저 보기 (설정 없이)

`web/index.html`을 브라우저로 열면 예시 데이터로 움직이는 화면이 나옵니다. 주소 끝에 `?demo`를 붙여도 같습니다.

## 2. Supabase에 배포하기

필요한 것: [Supabase CLI](https://supabase.com/docs/guides/cli), Supabase 프로젝트 1개.

```bash
supabase login
supabase link --project-ref <프로젝트-ref>     # 대시보드 주소 /project/<ref> 의 값
supabase db push                              # tower_messages 표 만들기

cp .env.example .env                          # 값 채우기(아래 3장 참고)
supabase secrets set --env-file .env

supabase functions deploy tower --no-verify-jwt
```

`--no-verify-jwt`는 `supabase/config.toml`에도 적혀 있습니다. 함수가 Supabase 로그인 대신 `TOWER_*` 키로 직접 확인하기 때문에 끕니다.

배포 확인:

```bash
curl -H "x-tower-key: <TOWER_READ_KEY>" https://<프로젝트-ref>.supabase.co/functions/v1/tower
```

`channels` 배열이 오면 성공입니다. 아직 Gmail·Slack 값을 넣지 않았다면 그 칸은 `"status":"off"`로 나옵니다.

## 3. 환경변수 채우기

키·토큰은 **코드나 저장소에 넣지 않고** `supabase secrets set`으로만 넣습니다. `.env`는 `.gitignore`에 들어 있습니다.

### 관제탑 키 (필수)

```bash
openssl rand -hex 24   # 두 번 실행해서 하나는 TOWER_READ_KEY, 하나는 TOWER_INGEST_KEY
```

### Gmail (선택)

1. [Google Cloud 콘솔](https://console.cloud.google.com/)에서 프로젝트를 만들고 **Gmail API**를 사용 설정합니다.
2. OAuth 동의 화면을 만들고, 본인 계정을 테스트 사용자로 추가합니다.
3. 사용자 인증 정보 → OAuth 클라이언트 ID(웹 애플리케이션)를 만들고, 승인된 리디렉션 URI에 `https://developers.google.com/oauthplayground`를 넣습니다.
4. [OAuth 2.0 Playground](https://developers.google.com/oauthplayground) 오른쪽 위 톱니 → *Use your own OAuth credentials*에 클라이언트 ID·비밀번호를 넣고, 범위 `https://www.googleapis.com/auth/gmail.readonly`로 승인한 뒤 *Exchange authorization code for tokens*를 눌러 **Refresh token**을 복사합니다.
5. `GMAIL_CLIENT_ID`, `GMAIL_CLIENT_SECRET`, `GMAIL_REFRESH_TOKEN`에 넣습니다.

> 주의: OAuth 동의 화면이 '테스트' 상태이면 Google 정책상 refresh token이 7일 뒤 만료됩니다. 계속 쓰려면 앱 상태를 '프로덕션'으로 바꿔 주세요(본인만 쓰는 앱은 '확인되지 않은 앱' 경고가 뜨지만 사용할 수 있습니다).

### Slack (선택)

1. [api.slack.com/apps](https://api.slack.com/apps)에서 앱을 만들고 *OAuth & Permissions* → **User Token Scopes**에 다음을 추가합니다.
   `im:read`, `im:history`, `mpim:read`, `mpim:history`, `users:read`
   (공개 채널을 보려면 `channels:history`, 비공개 채널은 `groups:history`도)
2. 워크스페이스에 설치하고 `xoxp-`로 시작하는 **User OAuth Token**을 `SLACK_USER_TOKEN`에 넣습니다.
3. 특정 채널만 보고 싶으면 채널 ID를 `SLACK_CHANNELS=C0123,C0456`처럼 넣습니다. 비우면 DM·그룹 DM 최대 20곳을 봅니다.

## 4. 휴대폰에서 문자·카톡 보내기

휴대폰 자동화 앱에서 "알림(또는 문자)을 받으면 → HTTP 요청" 규칙을 만듭니다.

- 주소: `https://<프로젝트-ref>.supabase.co/functions/v1/tower/ingest`
- 방식: `POST`
- 헤더: `x-tower-key: <TOWER_INGEST_KEY>`, `content-type: application/json`
- 본문 예:

```json
{"source": "kakao", "sender": "{보낸 사람}", "title": "{알림 내용}"}
```

| 휴대폰 | 문자 | 카카오톡 |
|---|---|---|
| 안드로이드 | MacroDroid·Tasker 등: *SMS 수신* 트리거 → HTTP 요청 | 같은 앱의 *알림 수신(카카오톡 앱)* 트리거 → HTTP 요청 |
| 아이폰 | 단축어 → 개인용 자동화 → *메시지* 트리거 → *URL의 콘텐츠 가져오기* | 아이폰은 다른 앱 알림을 읽는 자동화가 없어 지원이 어렵습니다(추가 확인 필요) |

명령줄로 시험해 보기:

```bash
curl -X POST https://<프로젝트-ref>.supabase.co/functions/v1/tower/ingest \
  -H "x-tower-key: <TOWER_INGEST_KEY>" -H "content-type: application/json" \
  -d '{"source":"sms","sender":"테스트","title":"관제탑 연결 확인"}'
```

## 5. 전광판 띄우기

1. `web/index.html`을 브라우저로 엽니다(또는 Netlify·Vercel·GitHub Pages 같은 정적 호스팅에 올립니다).
2. 오른쪽 위 **설정**에 함수 주소(`https://<프로젝트-ref>.supabase.co/functions/v1/tower`)와 `TOWER_READ_KEY`를 넣고 저장합니다.
3. 기본 60초마다 새로고침됩니다. **문자·카톡 확인함**을 누르면 쌓인 알림 숫자가 0이 됩니다.

설정값은 그 브라우저의 localStorage에만 저장됩니다. 공용 컴퓨터에서는 쓰고 나서 설정을 지워 주세요. 전광판을 인터넷 주소에 올렸다면 `TOWER_ALLOWED_ORIGIN`에 그 주소를 넣어 다른 사이트에서 부르지 못하게 할 수 있습니다.

## 로컬에서 함수 돌려 보기

```bash
supabase start
supabase functions serve tower --no-verify-jwt --env-file .env
curl -H "x-tower-key: <TOWER_READ_KEY>" http://127.0.0.1:54321/functions/v1/tower
```
