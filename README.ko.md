# PaseoTerm

[简体中文](README.md) · [繁體中文](README.zh-TW.md) · [English](README.en.md) · [日本語](README.ja.md) · [한국어](README.ko.md) · [Français](README.fr.md) · [Русский](README.ru.md) · [हिन्दी](README.hi.md)

**한 번의 지시로 여러 머신을 병렬로.** PaseoTerm은 Cloudflare 기반 멀티 디바이스 콘솔입니다. PC, 서버, NAS, 휴대폰을 하나의 웹 UI에 연결하고, 그룹 채팅에서 클라우드 Agent를 지휘하거나 웹 터미널·파일·서비스 포워딩·모니터링을 직접 사용하세요. UI 언어: 간체/번체 중국어, 영어, 일본어, 한국어, 프랑스어, 독일어, 러시아어.

## 핵심 기능

- **그룹 채팅 Agent**: `@기기` / `@그룹` / `@all` 대상 지정, 클라우드 Agent가 분해·기기별 실행·요약. 자체 OpenAI 호환 엔드포인트/모델, 권한 모드·승인·하드 차단 포함.
- **터미널**: 멀티 디바이스 웹 터미널, 명령 힌트, 단축 항목, 안정적인 탭 번호. termBot이 해당 기기의 파일·서비스·단축 항목·예약 작업을 지원.
- **파일**: 멀티 디바이스 트리, 미리보기/편집, 기기 간 전송, 복사/잘라내기/붙여넣기, 전송 기록, 데스크톱 알림.
- **서비스 포워딩**: 하위 경로, 서비스 서브도메인, 미리보기 hash 세 입구로 웹 서비스 열기, 공개/비공개 제어.
- **운영**: 모니터링·경고, 예약 작업(통하는 채널로 자동 전환), 실행 감사, 설정 백업.

## 3채널

한 기기에 Paseo, Kettu, SSH 병용 가능. 우선순위 P>K>S, 실행당 한 채널, 타임아웃 재실행 없음, 온라인 표시는 P/K/S.

| 채널 | 연결 | 특징 |
| --- | --- | --- |
| Paseo | 페어링 링크 붙여넣기 | 릴레이 관통, 터미널/파일/서비스 터널 |
| Kettu | `kettu pair -y` 후 즉시 붙여넣기(약 5분) | 릴레이/직접. 공식 릴레이는 플랫폼에서 동일 계정 로그인 필요 |
| SSH | 호스트, 포트, 사용자, 비밀번호/키 | 직접 연결. 서비스 포워딩은 서비스 포트 공개 도달 필요 |

## 아키텍처

```text
브라우저/PWA → Cloudflare Worker + Durable Object(클라우드 Agent) → Paseo / Kettu / SSH → 기기
                                          └→ D1(기기, 세션, 기록)
```

## 배포 개요

**Worker가 플랫폼 본체**(API, Agent, 터널, 프론트엔드), **Pages가 현관**(메인 도메인 + 미리보기 hash 입구). Worker만으로도 동작(hash 입구 없음).

1. Cloudflare 계정, 로컬 Python 3(+requests), Node.js 22+.
2. Worker 배포: `CF_ACCOUNT_ID='<id>' CF_API_TOKEN='<token>' python3 deploy/deploy.py` (D1 생성, 로그인 토큰/키 생성, 업로드, 자체 점검. 파일 백업).
3. Pages 현관을 Worker에 바인딩해 배포하고 시스템 설정에 메인 도메인 입력.
4. 콘솔을 열어 생성 토큰으로 로그인, 모델 설정, 기기 추가.

자세한 내용은 콘솔 도움말과 [Agent 매뉴얼](skills/mesh-platform/SKILL.md) 참조.

## 라이선스

[AGPL-3.0](LICENSE)
