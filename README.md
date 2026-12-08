# 무빙 (Moving) Backend

이사 견적 매칭 서비스 API 서버입니다.

고객·기사 API와 관리자 API를 함께 제공합니다.

> 이 레포는 코드잇 풀스택 부트캠프 8인 팀 프로젝트([원본 BE](https://github.com/12-sprint-part4-project/12-moving-team3-BE) · [원본 FE](https://github.com/12-sprint-part4-project/12-moving-team3-FE))의 개인 포크입니다.
> 아래 ** 채팅** 섹션은 제가 담당한 부분을 정리한 것입니다. (2026.07.20 ~ 08.29, 6주)

## 💬 채팅 — 담당: 강정민

일반 사용자 1:1 채팅 도메인을 **기획부터 FE·BE 구현까지 단독으로 맡았습니다.**

| 실시간 1:1 채팅 | 클린봇 · 개인정보 마스킹 |
| :---: | :---: |
| ![실시간 채팅](./docs/images/moving_chat_realtime.gif) | ![클린봇·마스킹](./docs/images/moving_chat_filter.gif) |
| 왼쪽 고객 / 오른쪽 기사님 화면 | 비속어 안내 문구 치환, 전화·계좌번호 마스킹 |

### 구현한 것

- **채팅 구조 설계**: 채팅방·참여자·메시지·첨부·읽음 등 6개 테이블 설계, 메시지 이력은 커서 페이지네이션
- **REST + Socket.IO 역할 분리**: 상태 변경(전송·읽음·나가기)은 REST로 처리해 성공·실패를 응답으로 확인하고, 실시간 전달만 Socket.IO가 담당하도록 분리
- **채팅 클린봇**: 정확 일치로 먼저 거르고, 통과한 토큰만 OpenAI 임베딩(text-embedding-3-small) + pgvector 코사인 유사도로 변형 욕설 탐지
  - 임베딩 API 장애 시 유사도 검사만 건너뛰는 fail-open 처리로 채팅은 계속 동작
  - 'ㅋㅋ', 'ㅎㅎ' 같은 자모 토큰 오탐을 교차 테스트에서 발견해 검사 대상에서 제외
  - 금칙어 seed 후 임베딩 백필이 자동으로 이어지도록 인덱싱 자동화
- **연락처·계좌 마스킹**: 한글 숫자·전각 문자·구분자 우회 입력을 하나의 정규화 경로로 통합한 뒤, 문장은 유지하고 번호 부분만 `[연락처]`·`[계좌 정보]`로 치환
- **동시성 처리**: 동시 요청 시 채팅방 중복 생성을 트랜잭션 내 `SELECT … FOR UPDATE` 잠금으로 차단
- **첨부 파일**: S3 업로드 전 검증, 고아 파일 정리 로직을 공통 모듈로 추출해 채팅 첨부와 커뮤니티 게시글이 함께 쓰도록 리팩터링
- **테스트**: 채팅 도메인 단위 테스트 BE 45개 · FE 54개

### 측정한 것 (프로젝트 종료 후)

필터 성능을 직접 구성한 테스트 세트(106문장)로 측정했습니다. 실사용자 데이터가 아닌 **자체 테스트 세트 기준** 수치입니다.

| 항목 | 정확 일치만 | 최종 (유사도 0.55 + 자모 예외) |
| --- | --- | --- |
| 욕설 탐지율 (40문장) | 55.0% | **87.5%** |
| 철자·숫자 변형 욕설 | 2 / 20 | **15 / 20** |
| 전화·계좌번호 탐지율 (22문장) | 45.5% (초기 정규식) | **100%** |

- 초기 임계값 0.82에서는 정확 일치보다 한 건도 더 잡지 못해, 0.55로 낮춘 근거를 수치로 확인
- 대신 정상 대화 오탐이 20.6%로 늘어나는 트레이드오프가 있었고, 점수 분포를 분석해 변형 욕설과 정상어의 유사도 구간이 겹친다는 원인을 확인
- 허용어·정규화 개선은 규칙과 분리한 홀드아웃 세트(149문장)에서 오탐을 39.0% → 35.6%로밖에 줄이지 못해, 개발 세트 수치(2.9%)가 과대평가였음을 확인

### 종료 후 개선: 회색 구간 처리

임계값 하나로는 욕설과 정상어를 가를 수 없고, 임계값을 올리면 놓치는 욕설이 늘어납니다(0.60에서 탐지율 88.3% → 81.7%).
그래서 유사도를 세 구간으로 나눴습니다.

| 구간 | 처리 |
| --- | --- |
| 정확 일치, 또는 유사도 0.77 이상 | 메시지 차단 |
| 유사도 0.55 이상 0.77 미만 | 그 단어만 `*`로 가리고 전송, 원문은 관리자 검토 대상(`needsReview`)으로 저장 |
| 유사도 0.55 미만 | 통과 |

새 테스트 세트 300문장을 개발 150 / 홀드아웃 150으로 나누고, 차단 하한은 개발 세트로만 정한 뒤 홀드아웃은 한 번만 측정했습니다.

| 홀드아웃 (150문장) | 단일 임계값 0.55 | 회색 구간 0.55 / 0.77 |
| --- | --- | --- |
| 욕설을 놓치지 않은 비율 (차단 + 마스킹) | 80.0% | **80.0%** |
| 정상 메시지가 통째로 사라진 비율 | 24.7% | **2.4%** |
| 정상 메시지에서 단어 하나가 가려진 비율 | 0% | 12.9% |

- 놓치는 욕설은 늘리지 않고, 오탐이 나도 메시지 전체가 아니라 단어 하나만 가려지게 바꿨습니다.
- 남은 과제: 정상 대화의 약 13%가 관리자 검토로 넘어가는 부담, 일상어와 글자가 같은 금칙어의 정확 일치 오탐('뒤져' 등)
- 측정 방법·전체 결과: [`scripts/eval/README.md`](./scripts/eval/README.md)

### 대표 PR

- [BE #114 Socket.IO 실시간 채팅](https://github.com/12-sprint-part4-project/12-moving-team3-BE/pull/114)
- [BE #343 채팅 클린봇](https://github.com/12-sprint-part4-project/12-moving-team3-BE/pull/343)
- [FE #73 채팅 소켓 Provider · 실시간 캐시 반영](https://github.com/12-sprint-part4-project/12-moving-team3-FE/pull/73)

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
