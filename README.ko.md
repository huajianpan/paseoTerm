# paseoTerm

[简体中文](README.md) · [繁體中文](README.zh-TW.md) · [English](README.en.md) · [日本語](README.ja.md) · [한국어](README.ko.md) · [Français](README.fr.md) · [Русский](README.ru.md) · [हिन्दी](README.hi.md)

**한 번의 지시로 여러 기기를 병렬 실행.** paseoTerm은 Cloudflare에서 동작하는 멀티 디바이스 콘솔입니다. PC·서버·NAS·휴대폰(Termux)을 Paseo 또는 SSH로 하나의 웹 UI에 연결하고, 그룹 채팅에서 클라우드 에이전트에게 일괄 지시하거나 웹 터미널·파일·서비스 터널·모니터링을 직접 사용할 수 있습니다. UI 언어: 간체/번체 중국어, 영어, 일본어, 한국어, 프랑스어, 독일어, 러시아어.

## 기능
- 그룹 채팅 팬아웃: `@기기`, `@group:이름`, `@all`로 대상 지정, 클라우드가 분해·실행·요약.
- 클라우드 에이전트: OpenAI 호환 엔드포인트 직접 설정. 계획/확인/자동/전권 모드, 위험 명령 차단과 승인.
- termBot: 전체화면 터미널 옆 어시스턴트, 해당 터미널 안에서만 동작.
- 명령 힌트: 750개 명령, 5만+ 파라미터. 전체 줄+파라미터 후보, Alt+숫자 선택, Enter를 대신 누르지 않음. 사용자 집합은 트리/JSON/AI 초안 편집 가능.
- 듀얼 채널: 한 기기에 Paseo+SSH 동시 설정. Paseo 우선, 불가 시 라운드 전체 SSH 전환, 타임아웃 재실행 없음. 온라인 점으로 양쪽/P/S 표시.
- 터미널, 기기 간 파일, 서비스 접속(`/svc/<기기>/<포트>` 또는 서브도메인), 모니터링, 실행 감사, 예약 작업.

## 아키텍처
```text
브라우저/PWA → Cloudflare Worker + Durable Object(클라우드 에이전트) → Paseo relay / SSH → 기기
                                        └→ D1(기기·세션·기록)
```

## 빠른 배포
준비: Cloudflare 계정, 로컬 Python 3+requests, Node.js 22+. Paseo 서비스 터널은 daemon ≥ 0.17.6 필요, 구버전은 legacy-e2ee만(터널 없음). 신버전 daemon은 Node ≥ 22.16이 필요할 수 있음(공식 확인).
1. API 토큰 생성(Workers Scripts Edit, D1 Edit, Account Settings Read), Account ID 확인. 토큰은 환경변수에만.
2. 배포:
```bash
CF_ACCOUNT_ID='<Account ID>' CF_API_TOKEN='<API Token>' python3 deploy/deploy.py
```
D1 `paseo-mesh-db` 생성, `.mesh-token`/`.ssh-master-key` 생성(백업 필수, 재배포 시 유지), Worker 업로드(plain_text 바인딩)와 자가 점검 자동.
3. 출력 URL 접속, `.mesh-token`으로 로그인, 설정→Agent에서 모델 설정.

AI 원클릭 프롬프트: 중국어 README의 블록 복사.

## 기기 추가
- Paseo: 기기에서 daemon 실행→페어링 링크 생성(전권 자격증명으로 취급)→기기 추가에 붙여넣기.
- SSH: 호스트/포트/사용자와 비밀번호 또는 개인키. 연결 테스트 가능.
- 듀얼: 편집 화면에서 양쪽 입력, 부족한 채널 추가.

## FAQ
- 채팅 대기 지속: 모델 설정·잔액·실행 기록 오류 확인.
- 기기 오프라인: daemon/relay, SSH 포트포워딩 확인. 추가 즉시 탐지됨.
- 서비스 서브도메인: 도메인 풀+와일드카드 DNS 필요. SSH는 터널 없음.

## 라이선스
[AGPL-3.0](LICENSE): https://www.gnu.org/licenses/agpl-3.0.txt
