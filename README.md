# 무빙 (Moving) Backend

이사 견적 매칭 서비스 API 서버입니다.

고객·기사 API와 관리자 API를 함께 제공합니다.

> 코드잇 풀스택 부트캠프 8인 팀 프로젝트([원본 BE](https://github.com/12-sprint-part4-project/12-moving-team3-BE) · [원본 FE](https://github.com/12-sprint-part4-project/12-moving-team3-FE))의 개인 포크입니다.
>
> - 아래 **채팅** 섹션은 제가 담당한 부분입니다. (2026.07.20 \~ 08.29, 6주)
> - 프로젝트 종료 후 이 포크에서 욕설 필터 측정·개선, 읽음 모델 벤치마크, 채팅 안정성 개선을 이어서 진행했습니다.

## 💬 채팅 — 담당: 강정민

일반 사용자 1:1 채팅 도메인을 **기획부터 FE·BE 구현까지 단독으로 맡았습니다.**

| 실시간 1:1 채팅 | 클린봇 · 개인정보 마스킹 |
| :---: | :---: |
| ![실시간 채팅](./docs/images/moving_chat_realtime.gif) | ![클린봇·마스킹](./docs/images/moving_chat_filter.gif) |
| 왼쪽 고객 / 오른쪽 기사님 화면 | 비속어 안내 문구 치환, 전화·계좌번호 마스킹 |

### 한눈에 보기

| 항목 | 결과 |
| --- | --- |
| 욕설 필터 (종료 후 개선) | 처음 보는 평가 세트 4개에서 정상 메시지 차단 **29.1% → 10.6%**, 욕설 탐지 **80.9% → 89.1%** |
| 읽음 상태 재모델링 | 메시지 10만 건 기준 읽음 행 **199,800 → 200**, 채팅방 목록 읽음 위치 조회 **9.9ms → 0.015ms** |
| 동시 요청 정합성 | 채팅방 중복 생성은 부모 행 잠금, 읽음 위치 후퇴는 조건부 `UPDATE`로 방지 |
| 채팅 안정성 (종료 후 개선) | 가구 나눔 채팅방에 20개를 동시에 요청하면 방이 10개까지 생기던 버그를 찾아 **1개**로 수정, 임베딩 요청 단어 **54% 감소** |
| 장애 대응 | 공용 DB 마이그레이션 장애로 멈춘 8명의 개발을 약 3시간 만에 재개 |
| 테스트·리뷰 | 테스트 BE 45개 · FE 54개, CodeRabbit 지적 96건 중 66건 반영 |

### 구현한 것

#### 실시간 구조

- **저장은 REST, 전달은 Socket.IO**
  - 팀은 메시지를 소켓으로 저장하려 했지만, 인증·검증·트랜잭션을 소켓에 다시 만들어야 하고 연결이 끊기면 저장 여부를 알 수 없었습니다.
  - 역할 분리를 제안해 채택했습니다. 상태 변경(전송·읽음·나가기)은 REST로 처리해 성공·실패를 응답으로 확인하고, 실시간 전달만 Socket.IO가 맡습니다.
  - 소켓 이벤트가 REST 응답보다 먼저 와서 보낸 메시지가 두 번 보이던 문제는, 다른 탭도 받아야 하므로 소켓은 유지하고 캐시에 넣을 때와 그리기 직전에 `messageId`로 걸렀습니다.
- **채팅 구조 설계**: 채팅방·참여자·메시지·첨부·읽음 등 6개 테이블, 메시지 이력은 커서 페이지네이션

#### 동시 요청과 데이터 정합성

- **채팅방 중복 생성 방지** (CodeRabbit 지적)
  - 문제: 같은 견적에 동시 요청이 오면 방이 두 개 생길 수 있음
  - 판단: 기존 방 재사용·방 유형 전환 규칙은 유니크 제약으로 표현할 수 없고, 아직 없는 방은 잠글 수 없음
  - 해결: 부모인 견적 요청 행을 `SELECT … FOR UPDATE`로 잠근 뒤 다시 조회해 방 1개를 보장 (잠금 범위는 견적 요청 1건)
- **읽음 위치 후퇴 방지** (CodeRabbit 지적)
  - 문제: 조회 후 저장하는 구조라, 두 요청이 겹치면 늦게 온 작은 값이 덮어써 읽음 위치가 뒤로 감
  - 판단: 읽음은 자주 호출돼 행 잠금은 대기만 늘림
  - 해결: "저장된 값보다 클 때만 갱신"을 `UPDATE` 조건에 넣어 잠금 없이 쿼리 한 번으로 처리
- **읽음 상태 재모델링**
  - 문제: 읽음 처리마다 (메시지, 읽은 사람) 행이 쌓여, 채팅방 목록을 띄울 때 내 읽음 행을 전부 읽어야 했음
  - 해결: 방·참여자당 "마지막으로 읽은 메시지" 1행으로 바꾸고, 기존 데이터는 마이그레이션 SQL로 이전
  - 결과: [벤치마크](#읽음-상태-재모델링-벤치마크-프로젝트-종료-후)
- **재입장 중복 차단**
  - 대화 이력을 남기려고 나가기를 `left_at`으로만 표시해, 일반 유니크 제약으로는 재입장이 막혔습니다.
  - 활성 참여자에만 걸리는 부분 유니크 인덱스(`left_at IS NULL`)로 중복 참여만 막았습니다.

#### 콘텐츠 필터

- **2단계 욕설 필터 (클린봇)**
  - 정확 일치로 먼저 거르고, 통과한 토큰만 OpenAI 임베딩(`text-embedding-3-small`) + pgvector 코사인 유사도로 변형 욕설을 찾습니다.
  - 정규식만으로는 변형 철자를 놓치고, 메시지마다 LLM을 부르면 비용과 지연이 커서 2단계로 나눴습니다.
  - 임베딩 API 장애 때는 유사도 검사만 건너뛰어(fail-open) 채팅은 계속 동작합니다.
  - 금칙어 seed 후 임베딩 백필이 자동으로 이어지게 했습니다.
- **연락처·계좌 마스킹**: 한글 숫자·전각 문자·구분자 우회 입력을 하나의 정규화 경로로 모은 뒤, 문장은 그대로 두고 번호만 `[전화번호]`·`[계좌번호]`로 바꿉니다.
- **첨부 파일**: S3 업로드 전 검증과 고아 파일 정리 로직을 공통 모듈로 빼서 채팅 첨부와 커뮤니티 게시글이 함께 씁니다.

#### 협업과 운영

- **공용 DB 마이그레이션 장애 복구**
  - 문제: Prisma가 공용 개발 DB의 reset을 요구해 8명의 개발이 멈춤
  - 원인 분석: 팀원들의 에러를 레포의 migration 파일, DB의 적용 기록, 실제 스키마와 대조해 checksum 불일치 / 커밋되지 않은 migration / 스키마 drift로 나눔
  - 해결: 파일이 없는 migration은 개별 복구가 안 되고 개발용 DB라 seed로 다시 채울 수 있어, 팀과 확인한 뒤 한 명(본인)만 reset하고 동기화 순서(pull → generate → status 확인 → deploy)를 안내
  - 결과: 약 3시간 만에 복구. 적용된 migration 수정 금지, 스키마 변경과 migration은 같은 PR 등 규칙을 남겨 종료까지 재발 없음
- **교차 테스트 피드백 반영**: 다른 팀이 직접 써 보고 준 제보 2건을 재현해 수정
  - 반려·확정된 견적에도 채팅이 전송되던 문제 → 견적 생성·지정 때 채팅방의 견적 연결과 방 유형을 함께 갱신하고, 전송 API가 견적 요청 상태(만료·취소·완료)와 반려 여부를 확인해 서버에서 거부
  - 'ㅋㅋ'가 욕설로 막히던 문제 → 임계값을 올리면 변형 욕설을 다시 놓치므로, 자모 토큰만 검사에서 빼고 회귀 테스트로 고정
- **테스트·리뷰**
  - BE 45개: DB 대신 가짜 레포지토리를 넣은 단위 테스트로 권한, 반려·완료된 견적의 전송 차단, 첨부 검증, 우회 입력 판정 확인
  - FE 54개: 소켓 이벤트의 캐시 갱신 규칙(오래된 메시지 무시, 읽음 위치 후퇴 금지) 고정
  - CodeRabbit 지적 96건 중 66건 반영. 팀 공통 API 계약과 운영 DB 마이그레이션 관련 제안은 범위 밖이라 보류

### 욕설 필터 측정과 개선 (프로젝트 종료 후)

직접 구성한 테스트 문장으로 측정했습니다. 실사용자 데이터가 아닌 **자체 테스트 세트 기준** 수치입니다.

**0) 종료 시점 성능** (테스트 세트 106문장)

| 항목 | 정확 일치만 | 종료 시점 (유사도 0.55 + 자모 예외) |
| --- | --- | --- |
| 욕설 탐지율 (40문장) | 55.0% | **87.5%** |
| 철자·숫자 변형 욕설 | 2 / 20 | **15 / 20** |
| 전화·계좌번호 탐지율 (22문장) | 45.5% (초기 정규식) | **100%** |

- 초기 임계값 0.82에서는 정확 일치보다 한 건도 더 잡지 못해, 0.55로 낮춘 근거를 수치로 확인했습니다.
- 대신 정상 대화 오탐이 20.6%로 늘었고, 점수 분포를 보니 변형 욕설과 정상어의 유사도가 0.59\~0.77로 겹쳤습니다.

**1) 규칙 추가와 과대평가 확인 (1차)**

- Cursor로 허용어·정규화 규칙을 추가해 기존 세트의 오탐을 20.6% → 2.9%로 낮췄습니다.
- 하지만 규칙을 만들 때 쓰지 않은 홀드아웃 149문장에서는 35.6%(개선 전 39.0%)였습니다. 2.9%는 과대평가였습니다.

**2) 유사도 회색 구간 (2차)**

- 임계값을 올리면 놓치는 욕설이 늘어납니다. (0.60에서 탐지율 88.3% → 81.7%)
- 그래서 애매한 유사도 구간(0.55\~0.77)은 차단 대신 그 단어만 `*`로 가리고, 원문은 관리자 검토 대상(`needsReview`)으로 저장하게 바꿨습니다.

**3) 반복 측정 (3차)**

한 번 잰 숫자를 믿지 않으려고, AI 세션을 나눠 평가 세트를 따로 만들고 같은 절차(개발 세트로 기준 결정 → 홀드아웃 1회 측정)를 세트 5개에서 반복했습니다.

- 유지된 것: 유사도 때문에 차단된 정상 메시지는 5세트 모두 0\~1건
- 흔들린 것: 정상 메시지 차단은 세트에 따라 2.4\~30.6%
- 원인: 남은 차단은 대부분 금칙어가 다른 단어 속에 묻힌 **정확 일치** 오탐('즉시발송', '아저씨 팔')

**4) 단어 경계 처리와 우회 표기 차단 (4차, 현재 코드)**

정확 일치에 걸렸을 때, 어떤 모양으로 걸렸는지에 따라 처리를 나눴습니다.

| 걸린 모양 | 예 | 처리 |
| --- | --- | --- |
| 독립된 단어, 뒤에 조사·어미, 글자 사이 구분자 | 욕설만 단독으로 쓰거나, 조사나 구분자를 붙인 경우 | 차단 |
| 다른 단어 속에 묻힌 일치 | '즉시발송', '아저씨 팔' | 그 부분만 가리고 관리자 검토 |
| 영문 자판·기호·된소리 초성 우회 | 한글 욕을 영문 자판으로 치거나, 영어 욕의 글자를 기호로 바꾸거나, 된소리 초성만 쓴 경우 | 차단 (새로 잡음) |

정확 일치에 걸리지 않은 표현은 기존처럼 유사도로 판단합니다. (0.77 이상 차단, 0.55\~0.77 단어만 가리고 검토, 0.55 미만 통과)

규칙을 정한 뒤 새로 만든 평가 세트 4개(각 150문장)로 한 번만 측정했습니다.

| 홀드아웃 4세트 평균 | 3차 구조 | 4차 (현재) |
| --- | --- | --- |
| 정상 메시지가 통째로 사라진 비율 | 29.1% | **10.6%** |
| 욕설을 놓치지 않은 비율 (차단 + 마스킹) | 80.9% | **89.1%** |
| 관리자 검토 대상 (정상 메시지 마스킹) | 4.1% | 22.6% |

- **대가**: 관리자 검토량이 늘었습니다. 다음 과제로 검토 대상 메시지만 LLM에 문맥 판단을 맡기는 방식을 정리했습니다.
- **남은 한계**: 남은 정상 차단은 '꺼져 있어요'(전원)처럼 금칙어와 글자까지 같은 일상어라 문맥 없이는 구분할 수 없습니다.
- 측정 방법·세트별 결과: [`scripts/eval/README.md`](./scripts/eval/README.md)

### 읽음 상태 재모델링 벤치마크 (프로젝트 종료 후)

예전 모델((메시지, 읽은 사람) 행 누적)과 지금 모델((방, 참여자)당 1행)을 임시 PostgreSQL에서 같은 쿼리로 비교했습니다.

- 조건: 방 100개, 내 방 10개, 쿼리마다 `EXPLAIN ANALYZE` 50회 실행 후 중앙값

| 메시지 수 | 읽음 행 | 목록 읽음 위치 조회 | 안 읽은 20개 세기 |
| --- | --- | --- | --- |
| 1만 | 19,800 → 200 | 0.82ms → 0.015ms | 0.019ms |
| 10만 | 199,800 → 200 | 9.9ms → 0.015ms | 0.019ms |
| 100만 | 1,999,800 → 200 | 143.9ms → 0.026ms | 0.044ms |

- **대가**: 안 읽은 개수는 매번 세야 합니다. 다만 (방, 메시지 ID) 인덱스 범위 조회라 비용이 안 읽은 메시지 수에만 비례하고, 이 쿼리는 예전 모델에서도 같았습니다.
- 실행 방법·해석·한계: [`scripts/bench/read-status/README.md`](./scripts/bench/read-status/README.md)

### 채팅 안정성 개선 (프로젝트 종료 후)

변경 내용은 [PR #2](https://github.com/jeongmin00/12-moving-team3-BE/pull/2)와 [FE 커밋](https://github.com/jeongmin00/12-moving-team3-FE/commits/feat/chat-reliability)에 있습니다.

| 한계 | 고친 방법과 확인한 결과 |
| --- | --- |
| 채팅방 중복 방지를 단위 테스트로만 확인함 | 실제 PostgreSQL에 요청 20개를 동시에 보내는 테스트를 추가. 견적 채팅방은 1개였지만 가구 나눔 채팅방은 10개까지 생겨, 게시글 행을 잠가 1개로 수정 |
| 같은 단어가 와도 매번 임베딩 API를 호출함 | 단어별 결과를 LRU 캐시에 저장. 평가 문장 1,800개 기준 요청 단어 5,275개 → 2,418개, API 호출 26.7% 감소 |
| 응답을 받기 전에 끊기면 다시 보낼 때 두 번 저장될 수 있음 | `Idempotency-Key`가 같으면 처음 저장한 메시지를 반환. 같은 키로 20개를 동시에 보내도 1개만 저장 |
| 소켓이 끊긴 동안 온 메시지는 화면을 다시 열어야 보임 | 다시 연결되면 마지막 `messageId` 이후 메시지를 조회 |
| 잘못 가린 메시지를 되돌릴 수 없음 | 관리자 검토 API를 추가. 가림을 풀어도 전화번호와 계좌번호는 계속 가림 |

### 대표 PR

- [BE #114 Socket.IO 실시간 채팅](https://github.com/12-sprint-part4-project/12-moving-team3-BE/pull/114)
- [BE #343 채팅 클린봇](https://github.com/12-sprint-part4-project/12-moving-team3-BE/pull/343)
- [FE #73 채팅 소켓 Provider · 실시간 캐시 반영](https://github.com/12-sprint-part4-project/12-moving-team3-FE/pull/73)
- [포크 #1 회색 구간 처리와 홀드아웃 측정](https://github.com/jeongmin00/12-moving-team3-BE/pull/1)

## Team

|          [추명곤](https://github.com/hogu-giriboy)          |          [강정민](https://github.com/jeongmin00)          |          [박소정](https://github.com/sojeong0302)          |          [김나린](https://github.com/narin116)           |
| :---------------------------------------------------------: | :-------------------------------------------------------: | :--------------------------------------------------------: | :------------------------------------------------------: |
| <img src="https://github.com/hogu-giriboy.png" width="80"/> | <img src="https://github.com/jeongmin00.png" width="80"/> | <img src="https://github.com/sojeong0302.png" width="80"/> | <img src="https://github.com/narin116.png" width="80"/>  |
|              **관리자 인증**<br/>**운영 관리**              |                **채팅**<br/>**Socket.IO**                 |                  **인증/인가**<br/>**S3**                  |               **기사님 조회**<br/>**리뷰**               |
|           [최혜성](https://github.com/gptjd0204)            |            [한고은](https://github.com/NAYA3)             |           [김남진](https://github.com/knj980425)           |          [김상우](https://github.com/codribble)          |
|  <img src="https://github.com/gptjd0204.png" width="80"/>   |   <img src="https://github.com/NAYA3.png" width="80"/>    |  <img src="https://github.com/knj980425.png" width="80"/>  | <img src="https://github.com/codribble.png" width="80"/> |
|              **고객/기사님**<br/>**견적 관리**              |            **커뮤니티**<br/>**tiptap 에디터**             |            **관리자 통계**<br/>**서비스 관리**             |                **견적요청**<br/>**알림**                 |

## Tech Stack

![Node.js](https://img.shields.io/badge/Node.js-339933?style=flat-square&logo=nodedotjs&logoColor=white)
![Express](https://img.shields.io/badge/Express-000000?style=flat-square&logo=express&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?style=flat-square&logo=typescript&logoColor=white)
![PostgreSQL](https://img.shields.io/badge/PostgreSQL-4169E1?style=flat-square&logo=postgresql&logoColor=white)
![Prisma](https://img.shields.io/badge/Prisma-2D3748?style=flat-square&logo=prisma&logoColor=white)
![Socket.IO](https://img.shields.io/badge/Socket.io-010101?style=flat-square&logo=socketdotio&logoColor=white)
<br/>
![AWS S3](https://img.shields.io/badge/AWS%20S3-569A31?style=flat-square&logo=amazons3&logoColor=white)
![JWT](https://img.shields.io/badge/JWT-000000?style=flat-square&logo=jsonwebtokens&logoColor=white)
![Kakao](https://img.shields.io/badge/Kakao-FFCD00?style=flat-square&logo=kakao&logoColor=black)
![OpenAI](https://img.shields.io/badge/OpenAI-412991?style=flat-square&logo=openai&logoColor=white)
![Zod](https://img.shields.io/badge/Zod-3E67B1?style=flat-square&logo=zod&logoColor=white)
![Swagger](https://img.shields.io/badge/Swagger-85EA2D?style=flat-square&logo=swagger&logoColor=black)
![Sentry](https://img.shields.io/badge/Sentry-362D59?style=flat-square&logo=sentry&logoColor=white)

## Getting Started

```bash
git clone https://github.com/12-sprint-part4-project/12-moving-team3-BE.git
cd 12-moving-team3-BE
npm install
cp .env.example .env
```

`.env`에 DB, JWT, CORS 등 값을 채운 뒤:

```bash
npx prisma generate
npx prisma migrate dev
npm run dev
```

기본 포트는 `8000`입니다. (`PORT` 환경변수로 변경 가능)

환경변수 항목은 `.env.example`을 참고하세요.

Swagger: [http://localhost:8000/api-docs](http://localhost:8000/api-docs)

## Architecture

```text
Route → Controller → Service → Repository → Database
```

- **Route**: 엔드포인트, 미들웨어
- **Controller**: 요청/응답만 처리
- **Service**: 비즈니스 로직, 트랜잭션
- **Repository**: Prisma 데이터 접근만

## Folder Structure

```text
src
├── routes         # 엔드포인트
├── controllers    # 요청/응답
├── services       # 비즈니스 로직
├── repositories   # Prisma 데이터 접근
├── schemas        # Zod 검증
├── middlewares
├── sockets        # Socket.IO
├── jobs           # 크론
├── docs           # Swagger
├── config
├── constants
├── dtos
├── lib
├── utils
└── app.ts
prisma             # 스키마, 마이그레이션
scripts
```

## API

| Prefix                              | 설명                           |
| ----------------------------------- | ------------------------------ |
| `/api/auth`                         | 회원가입, 로그인, 카카오, 토큰 |
| `/api/users/customers`              | 고객 프로필                    |
| `/api/users/movers`                 | 기사 프로필                    |
| `/api/movers`                       | 기사 목록                      |
| `/api/estimate-requests`            | 견적 요청                      |
| `/api/designated-estimate-requests` | 지정 견적                      |
| `/api/review`                       | 리뷰                           |
| `/api/favorites`                    | 찜                             |
| `/api/chat`                         | 채팅                           |
| `/api/notifications`                | 알림                           |
| `/api/posts`                        | 커뮤니티                       |
| `/api/reports`                      | 신고                           |
| `/api/admin/*`                      | 관리자                         |

성공:

```json
{
  "data": {},
  "meta": {}
}
```

에러:

```json
{
  "error": {
    "code": "ERROR_CODE",
    "message": "Error message"
  }
}
```

## Commit Convention

`type: 커밋 메시지`

| Type       | 설명              |
| ---------- | ----------------- |
| `feat`     | 기능 추가 ✨      |
| `fix`      | 버그 수정 🐛      |
| `refactor` | 리팩토링 ♻️       |
| `style`    | UI/스타일 수정 🎨 |
| `docs`     | 문서 수정 📝      |
| `chore`    | 설정 변경 🔨      |
| `perf`     | 성능 개선 ⚡      |
| `remove`   | 기능 삭제 🔥      |
