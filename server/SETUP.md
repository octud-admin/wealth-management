# 서버 설치 가이드 — Vercel (무료)

대시보드 = `https://wealth.octud.com` (팀 공용 주소, 옛 주소 `wealth-pi-ebon.vercel.app`도 같은 서버). API는 같은 주소의 `/api/*`.

## 구조
- `api/` — health · prices(네이버 시세) · auth · state · history · snapshot · fx(환율) · closes(일별 종가) · index(벤치마크 지수) · backup · **page**(대시보드 화면 서빙) · **ext**(확장 API — `?fn=alerts` 자동 알림 · `?fn=long` 20년 재현 데이터)
- `lib/store.js` — Upstash Redis 저장소, 인증, 스냅샷
- `lib/alerts.js` — 알림 조건 판정 · 발송 (텔레그램 / 슬랙 / 메일) · 월간 나침반 요약
- `lib/long.js` — 20년 재현용 장기 데이터 (Yahoo 월봉 · FRED 환율·금리 · 네이버 월봉)
- `public/` — 디자인 시스템·폰트·로고·런타임(support.js) 정적 파일 (변경 거의 없음)
- `vercel.json` — `/` = `public/index.html`(no-cache), 매일 16:30 KST 스냅샷 Cron (스냅샷 뒤 알림 점검), 함수 최대 30초

## 대시보드 화면 업데이트 방식 (2026-12-01 변경)
대시보드 화면 = **`server/public/index.html`** (정적 파일, `/`에서 바로 서빙). 수정은 이 파일을 GitHub에 커밋 → Vercel 자동 배포(약 1분) → 반영.
- Claude가 대시보드 프로젝트에서 고친 `Investment Dashboard.dc.html`을 그대로 `server/public/index.html`로 복사해 커밋합니다. 비밀번호·토큰 불필요.
- 예전 방식(`PUT /api/page` → Redis `page:html`)은 더 이상 `/`에 쓰이지 않습니다. `api/page.js`는 함수 개수(12개) 유지를 위해 남겨 둠 — `/api/page`로 열면 마지막으로 PUT한 옛 화면이 나오니 쓰지 마세요.
- 실제 공개 범위는 예전과 같음: 화면 파일은 로그인 없이 누구나 받을 수 있으므로 실제 수치를 코드 기본값으로 넣지 않습니다.

## 최초 설치 (완료됨)
1. GitHub `octud-admin/wealth-management` 에 프로젝트 푸시
2. Vercel → Add New Project → 저장소 Import → **Root Directory = `server`**
3. Storage → Upstash for Redis(Free) → Connect (prefix `KV`)
4. Environment Variables: `PASSWORD`, `SECRET`, `CRON_SECRET`
5. Redeploy → `/api/health` 확인

## 나침반 · 20년 재현 데이터 (`/api/ext?fn=long`)
지금 목표 비중을 과거 20년에 적용해 보기 위한 월간 데이터. 키·설정 불필요, 3일 캐시(Redis `long`).
- 대체 지수: Yahoo 월봉 수정종가 — QQQ · SCHD(이전 DVY) · EWJ · KODEX 200 · ASHR(이전 FXI) · INDA(이전 EPI · 센섹스) · GLD · TLT · SPY(연도별 비교)
- FRED: 원/달러(DEXKOUS) · 루피(DEXINUS) · 미국 10·30년 금리(DGS10·DGS30) · 한국 국고채 10년(IRLTLT01KRM156N) · 한국 3개월 금리(IR3TIB01KRM156N) · 한국 소비자물가(KORCPIALLMINMEI)
- 네이버 월봉: 보유 ETF — 대체 지수와 겹치는 기간 상관 검증, 한국 30년 듀레이션 보정용

## 자동 알림 (평일 16:30)
Cron 스냅샷 직후 아래 조건을 점검해 **새로 생긴 것만 1회** 보냅니다. 해소되면 다시 무장.
- 자산군 밴드 이탈 (주식·채권 ±7%p · 금 ±5%p · 현금성 없음) · 종목 밴드 ±5%p 이탈 (ETF 2개 이상 자산군) — state.rules = 대시보드가 동기화 (2026-11-23 상대 25% 규칙 폐지)
- 현재 보유 기준 고점 대비 −5 / −10 / −15 / −20% (가장 깊은 단계만) · 하루 −3% 이상
- 비중 변경 제안 30일 유예 만료 · 정기 리밸런싱(사업연도 초 1월) 7일 전 / 도래 · 12월 사업연도 말 손실 상계 점검(평가손실 종목이 있을 때) · 예수금 분할 2·3회차 매수일
- **월간 나침반**: 매월 첫 실행 때, 대시보드가 마지막으로 저장한 나침반 요약(손익 · 지금 시장 숫자, Redis `compass`)을 1회 발송

채널 — 환경변수가 있는 것만 사용 (여러 개 가능):
| 채널 | 환경변수 |
|---|---|
| 텔레그램 | `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` |
| 슬랙 | `SLACK_WEBHOOK_URL` |
| 메일 (Resend) | `RESEND_API_KEY`, `ALERT_EMAIL`(쉼표로 여러 명), `ALERT_FROM`(인증한 도메인 주소) |

텔레그램 설정: @BotFather → `/newbot` → 토큰 · 알림 받을 단체방에 봇 초대 → 방에 메시지 1개 → `https://api.telegram.org/bot<토큰>/getUpdates` 의 `"chat":{"id":…}` 값이 채팅 ID.
환경변수 입력 → Redeploy → 대시보드 리밸런싱 탭 "트리거 현황" 맨 아래 **자동 알림 · 테스트**.

## API 요약
| 메서드 | 경로 | 인증 | 설명 |
|---|---|---|---|
| GET | / | – | 대시보드 (`public/index.html`) |
| GET/PUT | /api/page | PUT만 Bearer | 대시보드 HTML 조회/게시 |
| GET | /api/prices?codes=a,b | – | 네이버 현재가 (20초 캐시) |
| POST | /api/auth {password, remember} | – | 토큰 발급 — 12시간(remember면 30일). IP당 15분 5회 · 전체 1시간 50회 실패면 429 |
| GET/PUT | /api/state | Bearer | 저장 상태 / 부분 저장 + 이력 |
| GET | /api/history?limit=100 | Bearer | 변경 이력 |
| GET/POST | /api/snapshot | Cron 또는 Bearer | 평가금 스냅샷 (Cron이면 알림 점검까지) |
| GET/POST | /api/ext?fn=alerts | Bearer | GET 채널·최근 발송·현재 조건 / POST `{test}` 테스트 · `{run}` 지금 점검 · `{summary}` 나침반 요약 저장 |
| GET | /api/ext?fn=long&codes=a,b | Bearer | 20년 재현용 월간 데이터 (3일 캐시, `&refresh` 강제 갱신) |
| GET | /api/fx?from=YYYY-MM-DD | Bearer | USD/KRW 일별 환율 맵 (ECB 백필 + 네이버 당일) |
| GET | /api/closes?codes=a,b&from=YYYY-MM-DD | Bearer | 종목별 일별 종가 (네이버 일봉, Redis 캐시) |
| GET | /api/index?from=YYYY-MM-DD | Bearer | 코스피·S&P 500 일별 종가 (네이버 일봉 / stooq 보조) |
| GET | /api/backup?format=csv | Bearer | 전체 백업 |

## 무료 한도
함수 호출 월 100만, Cron 하루 1회(±1시간), Redis 256MB·1만 명령/일. 사용량은 연 5MB 수준.
**함수 파일은 배포당 12개까지** — 지금 `api/*.js` 12개. 새 API는 파일을 만들지 말고 `api/ext.js`의 `R`에 추가하고 `?fn=이름`으로 호출. 13개가 되면 빌드는 끝나도 "Deploying outputs"에서 실패하고 이전 배포가 그대로 남습니다 (2026-10-05 한 번 겪음).

## 로그인 (2026-11-23)
토큰 = `만료시각.서명`(HMAC, 키 = PASSWORD·SECRET). 만료되면 화면이 잠기고 다시 입장. PASSWORD나 SECRET을 바꾸면 모든 기기 토큰이 즉시 무효. 실패 횟수는 Redis `authfail:<IP>`(15분) · `authfail:all`(1시간) — 잠겼을 때 빨리 풀려면 Upstash Data Browser에서 해당 키 삭제.

## 데이터 복구
모든 변경 시점의 전체 데이터가 Redis `snap:<timestamp>` 키로 보존. Upstash 콘솔 Data Browser에서 해당 값을 `state` 키에 복사하면 복구.
