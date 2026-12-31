# 작성자 로그인용 Cloudflare Worker

## Google 로그인 초기 설정

처음 한 번만 설정합니다. Google 로그인과 기존 GitHub OAuth는 독립적으로 동작합니다. Google 로그인만 사용할 때는 GitHub OAuth 앱이나 Google 클라이언트 보안 비밀번호가 필요하지 않습니다.

1. [Google Cloud 클라이언트](https://console.cloud.google.com/auth/clients)에서 이 블로그용 웹 애플리케이션을 만들거나 기존 클라이언트를 선택하세요. 승인된 JavaScript 원본에 `https://day-fly.github.io`를 등록하세요. 경로는 생략합니다. 테스트 모드라면 작성자 계정을 테스트 사용자에 추가하세요. [Google 설정 안내](https://developers.google.com/identity/gsi/web/guides/get-google-api-clientid)
2. [GitHub 발행 키](https://github.com/settings/personal-access-tokens/new)는 `day-fly` 계정의 `my-diary`와 `my-diary-private` 저장소에만 접근할 수 있는 fine-grained token을 사용하세요. 두 저장소에서 Contents 읽기와 쓰기를 허용하세요. [GitHub 권한 안내](https://docs.github.com/en/rest/repos/contents)
3. 아래 명령은 저장소 루트에서 시작합니다. Google 로그인은 `wrangler.google.toml`의 별도 Worker에 배포합니다. 기존 GitHub OAuth Worker는 변경하지 않습니다. [Worker 보안 변수 안내](https://developers.cloudflare.com/workers/configuration/secrets/)

```bash
cd oauth-proxy
npm ci
npm test
npx wrangler login
npx wrangler deploy --config wrangler.google.toml
npx wrangler secret put --config wrangler.google.toml GOOGLE_CLIENT_ID
npx wrangler secret put --config wrangler.google.toml GOOGLE_AUTHOR_EMAIL
npx wrangler secret put --config wrangler.google.toml DIARY_GITHUB_TOKEN
```

각 프롬프트에는 차례로 Google 웹 클라이언트 ID, 허용할 Gmail 또는 Google Workspace 이메일 하나, GitHub 발행 키를 입력하세요. 이메일과 발행 키는 Git이나 사이트 설정에 넣지 마세요. 웹 클라이언트 ID만 로그인 버튼에 전달됩니다.

4. 저장소 루트의 `_config.yml`에서 `writer.google_worker`에 배포된 Worker의 HTTPS 주소만 입력하세요. 예를 들어 `https://my-diary-google-login.example.workers.dev`처럼 경로 없이 지정합니다. 사이트를 다시 빌드하고 배포하세요. 값이 비어 있으면 기존 GitHub 로그인만 표시됩니다.
5. `/my-diary/write/`에서 Google 계정을 선택하세요. 작성자 메뉴, 비공개 보관함 조회, 로그아웃을 확인합니다. 다른 계정으로는 작성 화면이 열리지 않아야 합니다.

### 세션과 권한

Worker는 Google 서명과 발급자, 대상 클라이언트, 발급 및 만료 시각, 이메일 인증 여부를 검사합니다. 최초 승인한 Google 계정의 고유 ID를 저장해 같은 이메일이 다른 계정으로 이전되어도 접근을 차단합니다. [Google 계정 검증 안내](https://developers.google.com/identity/gsi/web/guides/verify-google-id-token)

브라우저는 Google ID 토큰을 한 번 교환하고 이 블로그 전용 세션을 보관합니다. 기본 세션은 12시간이며 로그인 유지 선택 시 최초 로그인부터 최대 30일입니다. 로그아웃하면 브라우저에서 세션을 지우고 Worker에 세션 폐기를 요청합니다. 오프라인에서는 서버에 폐기 요청이 도달하지 않을 수 있습니다.

Worker는 두 일기 저장소로만 연결합니다. 쓰기는 main 브랜치의 글, 사진, 공개 프로필과 비공개 임시글·휴지통에 한정합니다. 발행 키가 만료되면 `npx wrangler secret put --config wrangler.google.toml DIARY_GITHUB_TOKEN`으로 갱신하세요.

## 기존 GitHub OAuth 로그인

`/write` 페이지의 "GitHub로 로그인" 버튼은 토큰 교환용 백엔드가 필요합니다.  
이 폴더의 Worker를 배포해서 OAuth exchange endpoint로 사용하세요.

## 1) GitHub OAuth App 생성

GitHub `Settings > Developer settings > OAuth Apps > New OAuth App`

- Application name: `My Diary Writer`
- Homepage URL: `https://day-fly.github.io/my-diary/`
- Authorization callback URL: `https://day-fly.github.io/my-diary/write/`

생성 후 `Client ID`를 `/write` 페이지의 `OAuth Client ID`에 입력합니다.

## 2) Worker 배포

1. `oauth-proxy/wrangler.toml.example`를 `oauth-proxy/wrangler.toml`로 복사
2. `ALLOWED_ORIGIN`을 블로그 도메인으로 수정
3. `GITHUB_CLIENT_SECRET`를 Worker secret으로 등록

```bash
cd oauth-proxy
npm ci
npx wrangler secret put GITHUB_CLIENT_SECRET
npx wrangler deploy
```

참고: 이 폴더에는 `.npmrc`가 포함되어 있어서 `npx`가 public npm registry(`https://registry.npmjs.org/`)를 사용합니다.

배포 URL(예: `https://my-diary-oauth-proxy.<subdomain>.workers.dev`)을
`/write` 페이지 `OAuth Proxy URL`에 넣으면 로그인 버튼이 동작합니다.

## 보안 메모

- `GITHUB_CLIENT_SECRET`는 절대 프론트엔드/저장소에 평문으로 넣지 마세요.
- `ALLOWED_ORIGIN`을 반드시 설정해서 다른 도메인 요청을 차단하세요.
