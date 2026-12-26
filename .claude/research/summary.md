# zGo Project Research Summary

> Last updated: 2026-12-26

> **2026-12-26 Architecture, Security & Stack Modernization Update:**
>
> - Upgraded to **React 19.3 + Vite 7.3 + vite-plugin-pwa 2.0 + Vitest 5.1 + Express 5.3 + Helmet 9 + better-sqlite3 13 + `@zebra/core@0.3.0`** with **0 `npm audit` vulnerabilities** (removed unused `uuid` / `@types/uuid`).
> - Fixed critical server bugs: `replayMoves` handicap stone initialization (`server/src/lib/goLogic.ts`), KataGo `stderr` root-only winrate parsing + stdin-start command timeout + crash backoff circuit breaker (`server/src/katago/engine.ts`), and admin AI settings allowlist (`ai_move_delay`, `ai_visits_multiplier`) + strict value validation + `token_version` JWT revocation (`server/src/routes/settings.ts`, `server/src/middleware/auth.ts`).
> - Added lightweight synchronous `POST /api/ai/critique`, `DELETE /api/online/rooms/:id`, `GET /api/health`, server-side single-execution `double_pass` scoring (`server/src/katago/scoring.ts`), `noServer` WebSocket upgrade path/Origin/per-IP guards, 30s ping/pong heartbeat, periodic DB retention cleanup, and Helmet CSP allowlists.
> - Migrated CORS and WebSocket rate limiting to `@zebra/core/server` (`createCorsDelegate`, `isCorsOriginAllowed`, `parseAllowedOrigins`, `createMemoryRateLimiter`) and client notifications to `@zebra/core/client` (`ToastContainer`, `createToastStore`).
> - Fixed client review/scoring preservation, `undoMove` main-line pruning, `O(N)` `getPathToNode`, `partialize` storage trimming, online optimistic gating/rollback, dark-mode contrast, i18n keys, and WCAG 2.1 keyboard navigation on `BoardCore`.

## 1. 프로젝트 개요

zGo는 KataGo AI 엔진을 기반으로 한 웹 바둑 애플리케이션이다. 오프라인(PvP/PvAI)과 온라인 멀티플레이어를 지원하며, 선생님 모드(Teacher Mode)를 통한 실시간 코칭과 복기 모드(Review Mode)를 통한 사후 분석 기능을 제공한다. PWA로 모바일 설치 가능.

### 핵심 기능

- **오프라인 대국**: PvP / PvAI (난이도 1–10, visits 기반 + temperature/playout advantage + 글로벌 성능 튜닝)
- **온라인 멀티플레이어**: WebSocket 기반, 실시간 대국, 채팅, 이모지, 무르기(1회/인), 캐릭터 아바타, 서버 단일 계가
- **선생님 모드**: 실시간 AI 추천 수, 전술 해설, 경량 동기 비판(`/api/ai/critique`)
- **복기 모드**: 저장된 기보 탐색, 승률 그래프, 변화도(variation) 탐색, 사석 판별
- **SSE 기반 게임 분석**: 복기 시 KataGo를 통한 자동 승률 분석 (throttled rAF batch 업데이트, 온라인 방 동시성 제한)
- **인증 시스템**: bcrypt + JWT (7일, `token_version` 즉시 폐기 지원), 5회 실패 → 15분 잠금, 최소 8자 / 최대 72바이트 비밀번호 정책
- **관리자 패널**: 언어, 테마(라이트/다크), 강조 색상, 폰트, AI 성능 튜닝(`ai_visits_multiplier`, `ai_temp_multiplier`, `ai_move_delay`), 비밀번호 관리
- **PWA**: vite-plugin-pwa 2 (Workbox pathname matcher, 인증/AI/기보/온라인 API 캐시 제외)
- **다국어**: 한국어/영어 i18n 지원 (AI 해설 및 `<html lang>` 동기화 포함)
- **다양한 바둑판**: 5x5 ~ 19x19, 접바둑(handicap) 0 또는 2–9 (9x9 이상, 1점 접바둑 및 소형판 접바둑 차단)
- **효과음**: 착수(Web Audio API), 패스, 승리/패배, 채팅 사운드 (볼륨 조절)

---

## 2. 기술 스택

| 영역 | 기술 |
| --- | --- |
| **Frontend** | React 19, TypeScript 6, Vite 7, Tailwind CSS 3.4 |
| **State** | Zustand 5 + Immer 11 (persist middleware, sessionStorage/localStorage) |
| **Data Fetching** | TanStack React Query 5 |
| **i18n** | i18next 27 + react-i18next 18 |
| **Backend** | Node.js 24, Express 5.3, TypeScript 6, CommonJS |
| **Database** | better-sqlite3 13 (WAL mode, retention cleanup), SQLite |
| **AI Engine** | KataGo (GTP protocol, child_process.spawn, exponential crash backoff) |
| **Realtime** | WebSocket (`ws` 8.23, `noServer` upgrade guard, 30s ping/pong) + JWT room tokens (24h) |
| **Auth & Security** | bcrypt 6 + jsonwebtoken 9 (HttpOnly, `token_version` revocation, `requireAdmin` / `requireAdminOrRoomToken`), Helmet 9 CSP, `@zebra/core/server` (`resolveJwtSecret`, CORS, rate limiter, `extractClientIp`), express-rate-limit 8 |
| **Shared Lib** | `@zebra/core@0.3.0` (UI, `ErrorBoundary`, `ToastContainer`, `createToastStore`, `resolveJwtSecret`, CORS, `createMemoryRateLimiter`, error masking, obfuscation) |
| **PWA** | vite-plugin-pwa 2 (Workbox) |
| **Build** | npm workspaces (`client` + `server`), Vite 7, tsc, Concurrently 10 |
| **Testing** | Vitest 5 (**20 files / 168 tests**: client 12 files / 98 tests + server 8 files / 70 tests) |
| **Code Quality** | ESLint 9 (client + server `eslint.config.mjs`), Prettier 3.10, Husky + lint-staged 17 |

---

## 3. 디렉토리 구조

```
zGo/
├── .claude/                         # AI agent 설정
│   ├── commands/                    # 슬래시 명령
│   └── research/                    # 프로젝트 분석 결과 (이 파일)
├── client/                          # React 프론트엔드 (FSD 아키텍처)
│   ├── public/                      # 정적 자산 (로고, mp3 효과음)
│   ├── index.html                   # PWA 메타 태그, 웹폰트 로드
│   ├── vite.config.ts               # Vite 7 + PWA + dev proxy(/api, /ws) + 코드 분할
│   ├── tailwind.config.js           # darkMode: "class", CSS 변수 테마, 호이스트된 @zebra/core dist 스캔
│   └── src/
│       ├── app/
│       │   └── App.tsx              # 인증 게이트 + ErrorBoundary + ToastContainer + 테마/언어/html[lang] 동기화 + 라우팅
│       ├── main.tsx                 # 엔트리 (QueryClientProvider + StrictMode)
│       ├── pages/
│       │   ├── MainPage.tsx         # 2-column 레이아웃
│       │   ├── AuthPage.tsx         # 로그인/초기 설정 페이지
│       │   └── OnlinePage.tsx       # 멀티뷰 온라인 (create/join/waiting/playing/farewell)
│       ├── widgets/
│       │   ├── GameLayout.tsx       # 반응형 레이아웃 + 전역 ConfirmModal
│       │   ├── BoardWidget.tsx      # 바둑판 컨테이너 + 온라인 알림(aria-live) + 호스트 전용 엔진 재시작
│       │   ├── SidebarWidget.tsx    # 오프라인 사이드바 (tablist: 대국/기록/관리)
│       │   ├── OnlineSidebarWidget.tsx  # 온라인 사이드바 (채팅, 플레이어 정보, 호스트 전용 선생님 토글)
│       │   ├── TeacherAdviceWidget.tsx  # AI 추천 수 + 경량 /api/ai/critique 표시
│       │   ├── ReviewPanelWidget.tsx    # 승률 그래프 + 복기 컨트롤 + 분기 칩
│       │   ├── online/
│       │   │   └── OnlineChatPanel.tsx  # 온라인 대국 채팅 패널 위젯
│       │   └── sidebar/
│       │       ├── GameStatusPanel.tsx    # 턴 표시 / 결과 / 복기 상태 (다크모드 대비 보강)
│       │       ├── SettingsPanel.tsx      # 게임 설정 (모드, 크기, AI 등)
│       │       ├── MatchHistory.tsx       # 전적 리스트 + AI 통계
│       │       ├── AdminPanel.tsx         # 관리자 패널 (테마, 언어, AI 성능 튜닝, 비번)
│       │       └── ChatHistoryModal.tsx   # 채팅 기록 모달 (@zebra/core Modal, 30개 레이지 로딩)
│       ├── features/
│       │   ├── board/
│       │   │   ├── ui/
│       │   │   │   ├── BoardCore.tsx       # SVG 바둑판 렌더러 (WCAG 2.1 키보드 네비게이션 + 라이브 리전)
│       │   │   │   └── GameControls.tsx    # 착수/무르기/패스/기권/재시작 컨트롤
│       │   │   └── lib/
│       │   │       ├── useAITurn.ts        # AI 자동 착수 훅 (비게임 설정 변경 시 요청 중단 방지)
│       │   │       ├── useAIHintQuery.ts   # 선생님 모드 AI 힌트 쿼리 훅
│       │   │       └── useGameScoring.ts   # 계가/사운드 훅 (복기 저장 결과 및 변화도 보존)
│       │   └── online/
│       │       └── ui/                    # CreateRoomForm, JoinRoomForm, WaitingRoom, CharacterSelector
│       ├── entities/
│       │   ├── board/lib/goLogic.ts       # 바둑 룰 (착수, 따냄, 자충수, 패)
│       │   ├── match/
│       │   │   ├── model/store.ts         # Zustand 중앙 게임 스토어
│       │   │   ├── model/types.ts         # HistoryNode, GameState 타입
│       │   │   └── lib/
│       │   │       ├── boardUtils.ts      # 보드 생성, 접바둑, O(N) getPathToNode
│       │   │       ├── treeUtils.ts       # 트리 직렬화/역직렬화
│       │   │       ├── useGamePath.ts     # 메인 분기 경로 훅 (useShallow)
│       │   │       └── useBranchPoints.ts # 변화도 분기점 훅 (useShallow)
│       │   └── online/model/
│       │       ├── store.ts               # 온라인 게임 Zustand 스토어 (연결 게이팅 + 에러 롤백/재동기화)
│       │       └── types.ts               # CharacterType, RoomInfo 등
│       └── shared/
│           ├── api/
│           │   ├── gameApi.ts             # REST + SSE 클라이언트 (`/ai/critique`, `DELETE /online/rooms/:id` 포함)
│           │   ├── wsClient.ts            # WebSocket 클라이언트 (4xxx 치명 종료 시 재연결 차단)
│           │   └── queryClient.ts         # React Query 인스턴스
│           ├── model/
│           │   └── toastStore.ts          # @zebra/core createToastStore 인스턴스
│           ├── config/
│           │   ├── i18n.ts                # i18next 설정 (ko 기본)
│           │   └── locales/               # ko/en translation.json
│           ├── lib/
│           │   ├── goUtils.ts             # getPlayerForMove, buildMoveHistory
│           │   ├── formatUtils.ts         # 게임 결과 텍스트 포맷
│           │   ├── sound.ts               # 효과음 재생 (오디오 풀 + 볼륨 0 가드 + resume catch)
│           │   ├── themeUtils.ts          # 테마/폰트/색상 CSS 변수 적용
│           │   └── router.ts              # 해시 기반 라우팅
│           └── types/board.ts             # BoardState, PlayerColor 타입
├── server/
│   ├── src/
│   │   ├── index.ts               # Express 서버 + Helmet CSP + /api/health + noServer WS 업그레이드 + Graceful Shutdown
│   │   ├── db.ts                  # better-sqlite3 (ZGO_DB_PATH 지원, retention cleanup, 복합 인덱스)
│   │   ├── middleware/
│   │   │   ├── auth.ts            # requireAdmin / requireAdminOrRoomToken + token_version 폐기 검증
│   │   │   └── cors.ts            # @zebra/core/server CORS 위임 미들웨어
│   │   ├── routes/
│   │   │   ├── ai.ts             # AI 착수/경량 비판(/critique)/SSE 분석/계가/재시작
│   │   │   ├── matches.ts        # 기보 CRUD
│   │   │   ├── online.ts         # 방 생성/조회/취소(DELETE)/참가/매치 조회
│   │   │   └── settings.ts       # 인증 + 설정 API (엄격 검증 + token_version 폐기)
│   │   ├── ws/
│   │   │   ├── onlineHandler.ts  # WebSocket 게임 로직 (속도 제한, 무르기 검증, 서버 단일 계가, 종료 후 채팅 차단)
│   │   │   └── roomManager.ts    # 인메모리 방 연결 관리 + 소켓 일괄 종료
│   │   ├── katago/
│   │   │   ├── engine.ts         # KataGo 프로세스 관리 + stdin 시점 타임아웃 + 지수 백오프 서킷 브레이커
│   │   │   ├── scoring.ts        # 공용 보드 동기화(komi 0.5/6.5) + KataGo 계가 서비스
│   │   │   ├── coords.ts         # 좌표 변환 (GTP ↔ xy) + 접바둑 좌표
│   │   │   └── tactics.ts        # 수 분류 (capture/saving/atari/cut 등) + 다국어 해설
│   │   └── lib/goLogic.ts        # 서버측 착수 검증 + 접바둑 포함 보드 재생(`replayMoves`) + `isValidHandicap`
│   ├── eslint.config.mjs         # 서버 ESLint 설정
│   ├── vitest.config.ts          # 서버 Vitest 설정 (`ZGO_DB_PATH: ":memory:"`)
│   ├── katago/
│   │   ├── gtp_config.cfg        # KataGo 설정 (ponderingEnabled=false, nnCacheSizePowerOfTwo=18, 파일 로그 비활성)
│   │   └── katago-model.bin.gz   # AI 모델 (git 미포함)
│   └── __tests__/                # 서버 테스트 (8 files / 70 tests)
├── Dockerfile                     # 멀티스테이지 빌드 (`exec node dist/index.js`)
├── .npmrc                         # npm 12 @zebra/core Git 의존성 정책
└── package.json                   # 루트 npm workspaces 모노레포 + 보안 overrides
```

---

## 4. 서버 아키텍처

### 4.1 KataGo 프로세스 관리 (`engine.ts` / `scoring.ts`)

- **명령 큐 시스템**: `commandQueue`에 명령을 순차 처리하며, **stdin에 실제 기록되는 시점(`processNextCommand`)**에 60초 타임아웃을 시작해 큐 대기로 인한 오탐 타임아웃을 방지.
- **API 요청 큐**: `enqueueApiTask` (최대 50건)로 `/move`, `/analyze-game`, `/score`, 온라인 `double_pass` 계가를 직렬화.
- **승률 파싱 (stderr)**: `parseKataGoStderrLine`이 루트 라인(`^:\s*T\s+...W ...`)과 명시적 `winrate` 라인에서만 `latestWinRate`를 갱신하며, 후보 수 라인이 루트 승률을 덮어쓰지 않음.
- **지수 백오프 & 서킷 브레이커**: 예기치 않은 크래시 시 3s → 6s → 12s → 24s → 48s(최대 60s)로 백오프 재시작하며, 30초 이내 5회 연속 크래시 시 자동 재시작을 중단하고 수동 재시작(`/api/ai/restart`) 대기.
- **운영 리소스 튜닝 (`gtp_config.cfg`)**: `ponderingEnabled = false`, `nnCacheSizePowerOfTwo = 18`, 디스크 로그 비활성화(`logAllGTPCommunication = false`, `logSearchInfo = false`, `logDir` 주석 처리), `logToStderr = true` 유지.

### 4.2 API 엔드포인트

#### Health & AI

| Method | Path | 인증 | 설명 |
| --- | --- | --- | --- |
| GET | `/api/health` | - | SQLite `SELECT 1` + KataGo 준비 상태 확인 (200/503) |
| POST | `/api/ai/move` | Admin | AI 착수 또는 힌트 (`aiDifficulty`: 1–10, `teacherVisits`: 10–2000). Lv 1 파라미터 리셋 및 힌트 pass 시 `undo` 보장 |
| POST | `/api/ai/critique` | Admin | KataGo 호출 없이 동기 JS `tactics.ts`로 무시된 추천 수 비판 계산 |
| POST | `/api/ai/analyze-game` | Admin / Room | SSE 스트리밍 게임 분석 (5회/분 제한, 온라인 방 동시 1건 & 최대 500수, `komi 0.5/6.5`, `finally`에서 `maxVisits` 복원) |
| POST | `/api/ai/score` | Admin / Room | 계가 (`final_score` + `final_status_list dead`) |
| POST | `/api/ai/restart` | Admin | KataGo 수동 재시작 (서킷 브레이커 초기화) |

#### 기보

| Method | Path | 인증 | 설명 |
| --- | --- | --- | --- |
| POST | `/api/matches` | Admin | 기보 저장 (`DRAW` 승자 보존) |
| GET | `/api/matches` | Admin | 기보 목록 (DESC) |
| GET | `/api/matches/:id` | Admin | 기보 상세 (`sgfData` 포함) |
| DELETE | `/api/matches/:id` | Admin | 기보 삭제 |

#### 온라인

| Method | Path | 인증 | 설명 |
| --- | --- | --- | --- |
| POST | `/api/online/rooms` | Admin | 방 생성 (`isValidHandicap` 검증) → `roomId` + JWT(`role:host`, 24h) |
| GET | `/api/online/rooms/:id` | - | 방 정보 조회 (60회/분 rate limit) |
| DELETE | `/api/online/rooms/:id` | Host JWT | 대기 중(`waiting`) 방 취소 삭제 |
| POST | `/api/online/rooms/:id/join` | - | 방 참가 (원자적 `status='waiting'` 업데이트) → JWT(`role:guest`, 24h) |
| GET | `/api/online/rooms/:id/match` | Room JWT | 매치 데이터 + 채팅 기록 |
| WS | `/ws/online/:roomId` | Room JWT | 실시간 대국 (`noServer` 경로/Origin/IP당 20연결 제한, 30초 ping/pong, 메시지/채팅 rate limit) |

#### 인증 & 설정

| Method | Path | 인증 | 설명 |
| --- | --- | --- | --- |
| GET | `/api/settings/status` | - | 비밀번호 설정 여부 |
| POST | `/api/settings/setup` | - | 최초 비밀번호 설정 (`INSERT OR IGNORE` 레이스 방지, 8자~72바이트) |
| POST | `/api/settings/login` | - | 로그인 → JWT HttpOnly 쿠키 (`COOKIE_SECURE` env 지원, 5회 실패 → 15분 잠금) |
| POST | `/api/settings/refresh` | Admin | 토큰 갱신 (`token_version` 검증) |
| PUT | `/api/settings/password` | Admin | 비밀번호 변경 (8자~72바이트 + `token_version` 증가로 기존 세션 폐기) |
| POST | `/api/settings/logout` | Optional Admin | 유효 Admin 토큰 시 `token_version` 증가 + 쿠키 삭제 |
| GET | `/api/settings/config` | - | 허용 목록(`ALLOWED_CONFIG_KEYS`) 공개 설정 조회 |
| PUT | `/api/settings/config` | Admin | 허용 목록 설정 저장 (`language`, `theme`, `primary_color`, `font_family`, `ai_move_delay`, `ai_visits_multiplier`, `ai_temp_multiplier`, `default_board_size` 타입/범위 검증) |

### 4.3 AI 난이도 시스템 (`ai.ts`)

난이도 1–10 (`VISITS_MAP`):
- 1–5: 1 visit + temperature 5.0/3.0/2.0, playoutAdvantage -3.0/-2.0 (Lv 1: `chosenMovePrune 0`)
- 6–10: 2, 5, 10, 50, 100 visits + temperature 1.0/0.5/0.1, playoutAdvantage -1.0/-0.5/0.0
- 관리자 글로벌 배율(`ai_visits_multiplier`: 0.1–5.0, `ai_temp_multiplier`: 0.1–5.0, `ai_move_delay`: 0–10000ms) 적용

### 4.4 WebSocket 온라인 게임 (`onlineHandler.ts`)

- `room_state`에 `boardSize`, `handicap`, `winner`, `resultText` 포함.
- `handleMove`: `replayMoves`가 접바둑 흑돌을 초기 배치한 후 수순을 재생해 검증.
- `handlePass` (`double_pass`): 서버에서 `scorePositionWithKataGo`를 1회 실행해 `winner`/`result_text`를 DB에 저장하고 `deadStones`와 함께 양측에 브로드캐스트.
- `handleUndoRequest` / `handleUndoResponse`: 본인 착수 존재 여부(`canRequestOnlineUndo`) 및 중복 요청(`pendingUndoBy`) 차단.
- `handleChat`: 대국 종료(`finished`) 또는 방 폐쇄 시 차단.
- `handleLeave`: `room_closed` 브로드캐스트 후 소켓 일괄 종료(`closeRoomConnections`).

### 4.5 데이터베이스 유지관리 (`db.ts`)

- `idx_online_rooms_status_updated` 복합 인덱스 추가.
- `cleanupOldOnlineRooms()`: 시작 시 및 6시간 주기(`.unref()`)로 24시간 초과 `waiting` 방과 30일 초과 `finished`/장기 방 자동 삭제 (`ON DELETE CASCADE`로 채팅 동시 정리).

---

## 5. 클라이언트 아키텍처 (FSD 준수)

- **상태 영속화 최적화 (`entities/match/model/store.ts`)**: `partialize`에서 `board`, `isScoring`, `deadStones`, `ignoredRecommendation`, `teacherCritique` 등 대용량/임시 필드를 제외하고 `zgo-game-tree`로 복원.
- **성능 (`boardUtils.ts`, `useShallow`)**: `getPathToNode`를 `O(N)` `.parent` 포인터 체인 + 라이브 트리 노드 해석으로 최적화하고 `useGamePath`, `useBranchPoints`, `OnlinePage`, `WaitingRoom`에 `useShallow` 적용.
- **오프라인 복기/무르기/선생님 안정성**:
  - `undoMove`: 게임 종료 가드 + 되돌린 자식 분기 제거로 이후 착수가 메인 라인(`children[0]`) 유지.
  - `startReviewAnalysis`: `analysisAbort === abortController` 가드로 이전 분석 종료가 신규 분석 상태를 덮어쓰지 않도록 보호.
  - `useGameScoring`: 복기 모드에서 저장된 `winner`/`gameResultText` 및 변화도 탐색 시 결과 덮어쓰기/삭제 방지.
  - `TeacherAdviceWidget`: 경량 `/api/ai/critique` 호출 및 `currentNode.id` 기반 의존성으로 승률 갱신 시 비판 유실 방지.
  - `useAITurn`: 효과음/언어를 `useGameStore.getState()`로 동적 조회해 설정 변경이 AI 사고를 중단하지 않도록 개선.
- **온라인 안정성**:
  - 연결 상태(`connectionStatus === "connected"`) 게이팅, WS `error` 시 토스트 알림 + 서버 재동기화, 전체 수순 비교(`movesEqual`), 새로고침 시 종료된 방 복기 복원, 게스트 대상 관리자 전용 UI(엔진 재시작/선생님 모드/기보 저장) 숨김 및 생략.
- **WCAG 2.1 접근성 & UX**:
  - `BoardCore`: `tabIndex={0}`, 화살표 키 커서 이동, Enter/Space 착수, Escape 포커스 해제, `aria-live="polite"` 좌표 안내, `touchAction: "manipulation"`.
  - `App.tsx`: `document.documentElement.lang` 동기화 및 전역 `@zebra/core` `ToastContainer` 마운트.
  - 다크모드 텍스트 대비(`ReviewPanelWidget`, `GameStatusPanel`), `role="tablist"`/`radiogroup`/`alert`, `<label htmlFor>`/`autoComplete` 보강.

---

## 6. 테스트 현황

### Client (Vitest 5, 12 files / 98 tests)

- 바둑 로직/엣지 케이스, 좌표/유틸리티, 트리 직렬화/역직렬화, `O(N)` `getPathToNode` (300수 체인), 스토어 고급 동작(`undoMove` 메인 라인 보존 & 게임 종료 가드, `teacherVisits` 보존, `handicap=1` 정규화), 전역 다이얼로그, 사운드/WS 4xxx 종료, `useGameScoring` 복기 결과 보존, `BoardCore` WCAG 2.1 키보드 상호작용.

### Server (Vitest 5, 8 files / 70 tests — `:memory:` SQLite 격리)

- 좌표 변환/접바둑/전술 분석/i18n, `requireAdmin` vs `requireAdminOrRoomToken` 권한 분리, `@zebra/core` CORS 검증, KataGo `stderr` 루트 vs 후보 승률 파싱 & `parseFinalScore`, `settings` 허용 키/범위 검증/비밀번호 정책/`token_version` 폐기, `ai` 파라미터 검증 & 동기 `/api/ai/critique`, `replayMoves` 접바둑 초기화 & `onlineHandler` 무르기/채팅 가드.
