# PaseoTerm

[简体中文](README.md) · [繁體中文](README.zh-TW.md) · [English](README.en.md) · [日本語](README.ja.md) · [한국어](README.ko.md) · [Français](README.fr.md) · [Русский](README.ru.md) · [हिन्दी](README.hi.md)

**한 번의 지시로 여러 기기를 병렬 실행.** PaseoTerm은 Cloudflare에서 동작하는 멀티 디바이스 콘솔입니다. PC·서버·NAS·휴대폰(Termux)을 Paseo·Kettu·SSH로 하나의 웹 UI에 연결하고, 그룹 채팅에서 클라우드 에이전트에게 일괄 지시하거나 웹 터미널·파일·서비스 터널·모니터링을 직접 사용할 수 있습니다. UI 언어: 간체/번체 중국어, 영어, 일본어, 한국어, 프랑스어, 독일어, 러시아어.

## 기능
- 그룹 채팅 팬아웃: `@기기`, `@group:이름`, `@all`로 대상 지정, 클라우드가 분해·실행·요약.
- 클라우드 에이전트: OpenAI 호환 엔드포인트 직접 설정. 계획/확인/자동/전권 모드, 위험 명령 차단과 승인.
- termBot: 전체화면 터미널 옆 어시스턴트. 해당 터미널 읽기/입력 외에 파일·서비스 링크·바로가기·예약 작업 도구를 쓸 수 있습니다(대상은 현재 기기만. 예약 작업은 현재 기기로 고정되고 실행 시 연결된 채널로 자동 전환).
- 명령 힌트: 750개 명령, 5만+ 파라미터. 전체 줄+파라미터 후보, Alt+숫자 선택, Enter를 대신 누르지 않음. 사용자 집합은 트리/JSON/AI 초안 편집 가능.
- 트리플 채널: 한 기기에 Paseo+Kettu+SSH 병용 가능. 우선순위 P>K>S, 불가 시 라운드 전체 전환, 타임아웃 재실행 없음. 온라인 점은 P/K/S 조합 표시. 터미널 탭 번호는 실행/보류/종료 상태에서도 안정적이고 중복되지 않으며, 종료된 탭에 입력하면 같은 번호로 그 자리에서 재시작합니다.
- 터미널, 기기 간 파일, 서비스 접속(`/svc/<기기>/<포트>` 또는 서브도메인), 모니터링, 실행 감사, 예약 작업.

## 아키텍처
```text
브라우저/PWA → Cloudflare Worker + Durable Object(클라우드 에이전트) → Paseo / Kettu relay / SSH → 기기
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
- Kettu: 기기에 daemon 설치 후 `kettu pair -y` 실행, 페어링 링크를 즉시 붙여넣기(약 5분 유효). 공식 릴레이 사용 시 플랫폼 쪽에서도 같은 Kettu 계정 로그인 필요.
- 다중 채널: 편집 화면에서 Paseo/Kettu/SSH를 임의 조합, 부족한 채널 추가.

## FAQ
- 채팅 대기 지속: 모델 설정·잔액·실행 기록 오류 확인.
- 기기 오프라인: daemon/relay, SSH 포트포워딩 확인. 추가 즉시 탐지됨.
- 서비스 서브도메인: 도메인 풀+와일드카드 DNS 필요. SSH 기기도 서브경로/서브도메인/미리보기 hash 세 입구를 사용 가능(Worker가 호스트로 직접 전달하므로 서비스 포트가 공개 도달 가능해야 함). Paseo/Kettu는 루프백으로 터널링합니다.

## 라이선스
[AGPL-3.0](LICENSE): https://www.gnu.org/licenses/agpl-3.0.txt
