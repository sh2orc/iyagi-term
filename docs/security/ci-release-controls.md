# CI 설정과 릴리스 무결성 절차

[보안 감사](2026-09-17-security-audit.md) "남은 과제" 2·3번의 실행 절차다. 저장소를 GitHub로 옮겼으므로 감사 문서의 GitLab 필수 설정을 GitHub 설정으로 바꿔 적었다.

- 점검은 자동이고 읽기만 한다. GitHub 설정을 바꾸는 명령은 이 문서에만 있고 소유자가 직접 실행한다.
- 읽지 못한 항목은 통과가 아니라 실패로 센다.

## 1. CI 서버 설정 (2번)

### 점검

```sh
node scripts/repo-guard.mjs settings
```

`gh`에 소유자로 로그인한 상태에서 실행한다. GET 요청만 보낸다. 모두 `ok`면 종료 코드가 0이다.

| GitLab 필수 설정 | GitHub에서 같은 것 | 2026-12-14 상태 |
|---|---|---|
| 1. 러너 "Protected"·프로젝트 잠금 | 공개 저장소에 셀프호스티드 러너를 등록하지 않는다 | 충족(0개) |
| MR이 보호 변수를 못 쓰게 | 워크플로 토큰 기본값은 읽기, PR 승인 불가 | 충족 |
| 3. `main`·릴리스 태그 보호 | 룰셋 두 개(`.github/rulesets/`) | **미적용** — 룰셋 0개, `main` 보호 없음 |
| 2. 보호 브랜치 캐시 분리 | 캐시 키에 `github.ref`, 호스트 접근 잡은 캐시 없음(파일로 점검) | 충족 |
| 4. docker executor만 | GitHub 호스티드 러너는 잡마다 새 VM이다 | 해당 없음 |
| — | `release` 환경(2절에서 쓴다) | **미적용** — 없음 |

### 적용(소유자)

1. 룰셋을 만든다. `main`은 삭제와 강제 푸시를, `v*` 태그는 삭제·이동을 막는다. 우회 대상은 없다. 일반 푸시와 새 태그 만들기는 지금처럼 된다.

   ```sh
   gh api --method POST repos/sh2orc/iyagi-term/rulesets --input .github/rulesets/main.json
   gh api --method POST repos/sh2orc/iyagi-term/rulesets --input .github/rulesets/release-tags.json
   ```

2. 다시 점검해 3번이 `ok`인지 본다.

되돌리기: `gh api repos/sh2orc/iyagi-term/rulesets`로 id를 찾아 `gh api --method DELETE repos/sh2orc/iyagi-term/rulesets/<id>`.

적용하면 달라지는 일:

- 0.1.29 때처럼 태그를 옮기는 `git tag -f` + 강제 푸시가 거절된다. 잘못 만든 릴리스는 새 버전 번호로 다시 낸다.
- `main` 히스토리를 다시 쓰려면 룰셋을 잠시 끄고, 끝나면 켜고 점검한다.
- CGROUP 러너처럼 셀프호스티드 러너가 필요하면 이 공개 저장소가 아니라 비공개 사본에서 돌린다. YAML의 `if:`는 보안 경계가 아니다.

## 2. 릴리스 무결성 (3번)

| 요구 | 상태 |
|---|---|
| Developer ID 서명·공증 | 됨(0.1.0부터, 릴리스 Mac에서) |
| webgl 애드온 재빌드 비교 | 됨(`ci.yml`의 `frontend` 잡) |
| 보호 ref에서 CI 빌드 | 워크플로 작성됨(`release.yml`), **아직 한 번도 실행하지 않음** |
| 독립 채널 해시 | 같은 워크플로가 Sigstore 공개 로그에 출처 증명을 남긴다. 위와 같음 |

### 워크플로 구조

`release.yml`은 사람이 태그에서 직접 시작하고 **초안 릴리스**에서 멈춘다. 공개는 사람이 한다.

| 잡 | 하는 일 | 가진 권한 |
|---|---|---|
| `preflight` | 태그 이름, 네 파일의 버전, `main` 포함 여부, 같은 커밋의 CI 성공, `release` 환경 보호를 확인 | 읽기 |
| `build` | npm·cargo로 앱을 빌드(임시 서명) | 읽기. 비밀값·캐시 없음 |
| `sign` | 승인 뒤 `scripts/sign-notarize-macos.sh`만 실행 | Apple 비밀값 |
| `draft` | 출처 증명, SHA256SUMS, 초안 릴리스 | 릴리스 쓰기. 저장소 코드 실행 없음 |

외부 패키지 코드가 도는 잡에는 비밀값이 없고, 비밀값이 있는 잡은 빌드 코드를 돌리지 않는다. 액션은 커밋 SHA로 고정했다.

### 처음 한 번(소유자)

1. 1절의 룰셋을 적용한다.
2. 저장소 Settings → Environments에서 `release`를 만든다. Required reviewers에 본인을 넣고, Deployment branches and tags는 "Selected"로 바꿔 **태그** 규칙 `v*` 하나만 둔다. 이 환경이 없는 상태에서 `sign` 잡을 돌리면 GitHub가 보호 없는 환경을 새로 만든다. 그래서 `preflight`가 먼저 막는다.
3. 그 환경에만 비밀값을 넣는다(저장소 비밀값으로 넣지 않는다).
   - `APPLE_CERTIFICATE_P12_BASE64`, `APPLE_CERTIFICATE_PASSWORD`: Developer ID Application 인증서와 키를 내보낸 p12
   - `APPLE_API_KEY_P8`, `APPLE_API_KEY_ID`, `APPLE_API_ISSUER_ID`: 공증용 App Store Connect 팀 키(Developer 권한)
4. `node scripts/repo-guard.mjs settings`가 모두 `ok`인지 본다.

인증서 개인 키를 GitHub에 맡기는 결정이다. 원하지 않으면 3번을 건너뛰고 지금처럼 릴리스 Mac에서 서명한다. 그때는 보호 ref 빌드와 독립 채널 해시가 계속 남은 과제다.

### 릴리스마다

1. `releases/README.md`대로 버전·노트를 커밋해 `main`에 푸시하고 CI가 성공하길 기다린다.
2. 태그를 만들어 푸시하고 워크플로를 시작한다.

   ```sh
   git tag v<버전> && git push origin v<버전>
   gh workflow run release.yml --ref v<버전>
   ```

3. `sign` 잡의 승인 요청에서 태그와 커밋을 확인하고 승인한다.
4. 초안의 DMG를 새 폴더에 받아 확인한다.

   ```sh
   gh release download v<버전> --dir <빈 폴더> && cd <빈 폴더>
   shasum -a 256 -c SHA256SUMS
   gh attestation verify IYAGI.Term_<버전>_aarch64.dmg --repo sh2orc/iyagi-term \
     --signer-workflow sh2orc/iyagi-term/.github/workflows/release.yml --source-ref refs/tags/v<버전>
   xcrun stapler validate IYAGI.Term_<버전>_aarch64.dmg
   ```

5. 한 번 열어 본 뒤 노트를 채우고 공개한다. 하나라도 실패하면 초안을 지우고 새 버전으로 다시 시작한다.

### 막는 것과 못 막는 것

- 막는 것: 올린 뒤 설치 파일과 해시를 함께 바꾸기, 리뷰하지 않은 코드로 만든 파일 올리기, 릴리스 태그 옮기기.
- 못 막는 것: GitHub 계정을 통째로 빼앗은 사람. 룰셋을 끄고 새 증명을 만들 수 있다. 다만 증명마다 커밋과 워크플로가 공개 로그에 남아 나중에 드러난다.
- Windows·Linux 설치 파일은 아직 이 워크플로에 없고 서명도 없다.

### 지금 막혀 있는 것

- `main`의 최근 CI 실행 네 번이 모두 실패했다. 마지막 실행(9a83ab2, 0.1.33)에서 실패한 잡은 `linux-check`, `macos-check`, `windows-check`, `windows-pty-integration`, `bundle-macos`다. `preflight`는 같은 커밋의 CI 성공을 요구하므로, CI가 초록이 되기 전에는 릴리스를 시작할 수 없다. 이 조건은 일부러 넣었다(`ci.yml` 머리말의 "Tag or publish a release only from a green pipeline").
- `bundle-macos`는 `target/release/iyagi-termd`를 지우다 `Operation not permitted`로 멈춘다. `release.yml`은 데몬을 다른 폴더에 빌드해 그 단계를 피한다. 호스티드 러너에서 실제로 피해지는지는 확인하지 않았다.
