---
name: pr
description: blue-print-mcp의 작업을 브랜치 → PR → 리뷰 → 머지로 main에 올린다. 작업 브랜치 생성, 커밋, push, PR 생성, pr-reviewer 서브 에이전트 리뷰를 진행하고, 리뷰어가 CLEAN을 주면 squash 머지한다. 리뷰-수정 반복은 최대 3라운드.
---

# 브랜치 → PR → 리뷰 → 머지

요청: $ARGUMENTS

사용자가 `/pr`을 호출했거나 PR 생성을 직접 요청한 경우에만 이 절차를 시작한다. 그 요청은 이 PR의 리뷰 반영 커밋·push와, 리뷰어가 CLEAN을 준 뒤의 머지까지 포함한다 (CLAUDE.md 컨벤션).

## 1. 브랜치

- 현재 브랜치가 `main`이면 작업 브랜치를 만든다: `git switch -c <type>/<kebab-case-설명>`
  - type: `feat`, `fix`, `docs`, `refactor`, `test`, `chore`
- 이미 작업 브랜치라면 그대로 쓴다.

## 2. 커밋과 push

- 커밋 메시지는 `type: 요약` 형식 (CLAUDE.md 컨벤션). 성격이 다른 변경은 커밋을 나눈다.
- 작성자는 `Kyoungwoong`이어야 한다. `guard-git` hook이 다르면 커밋을 막고 설정 방법을 알려준다.
- `git push -u origin <브랜치>`

## 3. PR 생성

- `.github/pull_request_template.md` 형식을 채워 `gh pr create --base main --head <브랜치> --title "<type>: 요약" --body-file -`로 만든다.
- 확인하지 못한 것은 "검증" 섹션에 솔직하게 적는다.

## 4. 리뷰 루프

라운드 `r = 1`부터. **CLEAN이 나오면 그 라운드에서 바로 끝난다.** 3라운드는 상한일 뿐 매번 채우지 않는다.

1. `pr-reviewer` 서브 에이전트를 호출한다. 입력: PR 번호, 라운드 `r`.
2. `VERDICT: CLEAN`이면 5단계(머지)로 간다.
3. `CHANGES_NEEDED`이면:
   - `r < 3`: 필수 수정 항목을 고친다. 제안은 타당한 것만 반영한다. 리뷰어 지적이 틀렸다고 판단되면 고치지 말고 이유를 PR 코멘트로 남긴다. `fix: 리뷰 반영 (round r)`으로 커밋하고 push한 뒤 `r + 1`로 반복한다.
   - `r = 3`: 더 고치지 않고 멈춘다. 머지하지 않고, 남은 필수 수정 항목을 사용자에게 넘긴다.

## 5. 머지

- `gh pr merge <번호> --squash --delete-branch --match-head-commit <리뷰한 head sha>`
  - head sha는 `gh pr view <번호> --json headRefOid -q .headRefOid`로 얻는다. `--match-head-commit`은 확인과 머지 사이에 새 커밋이 push되면 머지를 실패시킨다.
- `guard-git` hook이 머지 직전에 확인한다: `Kyoungwoong` 계정이 남긴 최신 `pr-reviewer` 리뷰(제출 시각 기준)가 `verdict:CLEAN`이고, 그 리뷰가 PR의 **현재 head 커밋**을 대상으로 했는지. CLEAN 이후 커밋을 push했다면 다시 리뷰를 받아야 한다. PR 번호 생략과 `--repo`는 허용하지 않는다.
- 머지 후 `git switch main && git pull`로 로컬 main을 맞춘다.

## 6. 보고

- PR 링크, 진행한 라운드 수, 반영한 내용, 머지 여부, 남은 항목(있다면)을 짧게 보고한다.
