---
name: pr
description: blue-print-mcp의 작업을 브랜치 → PR → 리뷰 루프로 main에 올린다. 작업 브랜치 생성, 커밋, push, PR 생성, pr-reviewer 서브 에이전트로 최대 3라운드 리뷰-수정 반복까지 진행한다. 머지는 하지 않는다.
---

# 브랜치 → PR → 리뷰 루프

요청: $ARGUMENTS

사용자가 `/pr`을 호출했거나 PR 생성을 직접 요청한 경우에만 이 절차를 시작한다. 그 요청은 이 PR의 리뷰 반영 커밋·push까지 포함한다 (CLAUDE.md 컨벤션).

## 1. 브랜치

- 현재 브랜치가 `main`이면 작업 브랜치를 만든다: `git switch -c <type>/<kebab-case-설명>`
  - type: `feat`, `fix`, `docs`, `refactor`, `test`, `chore`
- 이미 작업 브랜치라면 그대로 쓴다.

## 2. 커밋과 push

- 커밋 메시지는 `type: 요약` 형식 (CLAUDE.md 컨벤션). 성격이 다른 변경은 커밋을 나눈다.
- `git push -u origin <브랜치>`

## 3. PR 생성

- `.github/pull_request_template.md` 형식을 채워 `gh pr create --base main --head <브랜치> --title "<type>: 요약" --body-file -`로 만든다.
- 확인하지 못한 것은 "검증" 섹션에 솔직하게 적는다.

## 4. 리뷰 루프 (최대 3라운드)

라운드 `r = 1`부터:

1. `pr-reviewer` 서브 에이전트를 호출한다. 입력: PR 번호, 라운드 `r`.
2. `VERDICT: CLEAN`이면 루프를 끝낸다.
3. `CHANGES_NEEDED`이면:
   - `r < 3`: 필수 수정 항목을 고친다. 제안은 타당한 것만 반영한다. 리뷰어 지적이 틀렸다고 판단되면 고치지 말고 이유를 PR 코멘트로 남긴다. `fix: 리뷰 반영 (round r)`으로 커밋하고 push한 뒤 `r + 1`로 반복한다.
   - `r = 3`: 더 고치지 않고 멈춘다. 남은 필수 수정 항목을 사용자에게 넘긴다.

## 5. 보고

- PR 링크, 진행한 라운드 수, 반영한 내용, 남은 항목(있다면)을 짧게 보고한다.
- **머지하지 않는다.** 머지는 사용자가 GitHub에서 직접 한다.
