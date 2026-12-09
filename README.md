# anonytalk — 로그인 없는 익명 단톡

링크로 들어오면 바로 대화가 보이는 익명 단체 채팅방입니다. 방은 하나뿐이라 링크로 들어온 사람은 모두 같은 대화방에 있습니다.

- 로그인 없음, 닉네임 없음 — 모든 메시지가 이름 없이 올라옵니다.
- 실시간 — 누가 치면 들어와 있는 모두에게 바로 뜹니다(SSE).
- 사용법: **주소를 친구들한테 공유**하면 끝. 어떤 경로로 들어와도 같은 대화방입니다.
- 메시지마다: 답장하기(원문 인용), 하트(개수는 모두에게 보이고, ❤️ 는 내가 누른 것만 — 누가 눌렀는지는 안 보임, 브라우저당 1번), 수정·× 삭제(내가 보낸 것만), 보낸 시각.
- 📎 사진·파일 첨부 — 한 번에 10개, 파일당 15MB까지. 사진은 말풍선 안에 보이고 누르면 크게 보기(넘기기·확대), 다른 파일은 눌러서 내려받기.
- 말풍선·버튼·미리보기·크게 보기 화면과 글꼴(Diphylleia, `public/fonts/OFL.txt`)은 Ask me 것을 그대로 썼습니다.

## 실행

Node.js 22.13 이상만 있으면 됩니다(외부 패키지 0개, 내장 SQLite 사용).

```bash
npm start          # http://localhost:3000
npm test           # 테스트
```

환경 변수

| 변수 | 기본값 | 설명 |
|---|---|---|
| `PORT` | `3000` | 포트 |
| `DB_FILE` | `./data.sqlite` | 대화 저장 파일 |
| `TRUST_PROXY` | (없음) | 리버스 프록시(Render, Railway 등) 뒤에서 돌릴 때 `1` |
| `UPLOAD_DIR` | `DB_FILE` 옆 `uploads/` | 첨부 파일 저장 폴더 |
| `UPLOAD_MAX_MB` | `800` | 첨부 전체 용량. 넘으면 가장 오래된 첨부부터 지움 |

## 배포 (Fly.io)

`main` 에 머지되면 GitHub Actions(`.github/workflows/fly.yml`)가 테스트 후 Fly.io 에 배포합니다.
처음 배포 때 앱(`anonytalk`)과 대화 저장 디스크(볼륨 `anonytalk_data`, 도쿄 리전)가 없으면 자동으로 만듭니다.
주소: https://anonytalk.fly.dev

미리 한 번만 해 둘 것: 저장소 **Settings → Secrets and variables → Actions** 에 `FLY_API_TOKEN` 등록
(Fly.io 조직 토큰. PC 에서는 `fly tokens create org` 로도 만들 수 있음).

SQLite 파일을 쓰므로 머신은 1대만 돌립니다(`--ha=false`). 서버리스(Vercel 등)는 맞지 않습니다.

로컬에서 도커로 돌려 보기:

```bash
docker build -t anonytalk .
docker run -p 3000:3000 -v anonytalk-data:/data -e TRUST_PROXY=1 anonytalk
```

## 구조

```
server.js         HTTP 서버 + API + 실시간 스트림
lib/db.js         SQLite 테이블 (messages, likes, files)
lib/security.js   도배 제한
public/           화면 (index.html, app.js, style.css, fonts/)
test/             통합 테스트
```

## 저장되는 것 / 안 되는 것

- 저장: 메시지 내용, 보낸 시각, 답장 대상, 좋아요 수, 첨부 파일(이름·크기)
- 사진의 촬영 위치(GPS)·기기 정보는 올리기 전에 브라우저에서 지우고, 서버에서도 한 번 더 지웁니다(JPEG).
  사진이 아닌 파일(문서 등) 안의 정보는 건드리지 않으니 그대로 올라갑니다.
- 첨부는 메시지와 함께 지워집니다. 올려 놓고 안 보낸 첨부는 1시간 뒤 지웁니다.
- 저장 안 함: 이름, 계정, IP, 기기 정보 — 누가 보냈는지 서버도 모릅니다.
- 수정·삭제 키는 보낸 브라우저에만 있습니다(서버엔 해시만). 브라우저 데이터를 지우면 그 전 메시지는 수정·삭제할 수 없습니다.
- 최근 1000개까지만 보관합니다. 도배 방지를 위해 같은 곳에서 10초에 30개까지만 보낼 수 있습니다(이 기록은 메모리에만 잠깐 있다 사라짐).
