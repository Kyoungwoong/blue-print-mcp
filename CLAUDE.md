# blue-print-mcp

Java 프로젝트의 소스코드를 정적 분석해 아키텍처 규칙 위반·변경 영향을 AI 에이전트에게 알려주는 MCP 서버. 구현은 TypeScript(Node.js).

- 소개와 시작 방법: [README.md](README.md), 자세한 사용법: [docs/usage.ko.md](docs/usage.ko.md)
- 설계 결정: [docs/adr/](docs/adr/README.md). **작업 전에 관련 ADR을 먼저 읽는다.**
- 현재 단계: **계획한 로드맵(Phase 0–4) 완료**. ADR-0015의 순서대로 기준선(ADR-0016), 분석 캐시(ADR-0017), `compare_architecture`(ADR-0018: git 기준 시점을 그때 분석해 작업 트리와 비교)를 구현했고, `analyze_architecture`는 기존 도구로 충분해 만들지 않는다(ADR-0019). Phase 5였던 `check_document_drift`도 만들지 않는다(ADR-0020). Phase 1 핵심 엔진, Phase 2 최소 MCP 서버(`get_dependency_graph`, `detect_architecture_violation`, 도그푸딩과 그 반영 ADR-0011), Phase 3(`analyze_change_impact`(ADR-0013), 에이전트 hook(ADR-0014), 각 도그푸딩)은 완료

## 작업 원칙

1. **결정은 ADR로 먼저.** 되돌리기 어렵거나 다른 설계에 영향을 주는 결정(라이브러리 선택, 데이터 모델, 출력 형식, 규칙 문법)은 코드보다 ADR을 먼저 쓴다. `/adr` 스킬을 사용한다.
   - 검토한 선택지와 **버린 이유**를 반드시 남긴다.
   - 사용자가 확정하지 않은 결정은 `Proposed`로 둔다.
   - `Accepted` ADR은 내용을 고치지 않는다. 결정이 바뀌면 새 ADR을 쓰고 기존 것을 `Superseded by ADR-XXXX`로 표시한다.
2. **정해진 범위만 구현한다.** 계획한 Phase는 모두 끝났다(ADR-0020). 새 기능은 필요해 보여도 구현하지 말고 제안만 한다.
3. **추측으로 라이브러리 API를 쓰지 않는다.** MCP SDK, tree-sitter 등 외부 라이브러리는 문서를 확인하고 사용한다.

## 아키텍처 원칙 (이 저장소 자체의 규칙)

- **핵심 엔진은 MCP와 분리한다.** 파서·그래프·규칙 엔진은 MCP SDK에 의존하지 않는 순수 라이브러리로 만든다. MCP 서버는 엔진을 감싸는 얇은 어댑터다. 나중에 CLI·CI에서도 같은 엔진을 쓴다.
- **그래프 모델은 언어 중립적으로.** Java 전용 개념(어노테이션, 패키지 문법)은 Java 파서 어댑터 안에만 둔다 (ADR-0002).
- **규칙 파일 의미론은 ADR-0003을 따른다.** 다중 매칭은 설정 오류, 미매칭은 `unassigned` 위반.
- **출력은 LLM이 읽는다.** 요약 우선, 결과 크기에 상한을 두고, 위반에는 `reason`과 수정 방향을 함께 담는다.

## 구조와 명령

- `src/core/`: 언어 중립 그래프 모델(ADR-0006), Tarjan SCC, 순환·패키지 뷰, 변경 영향 계산(`impact.ts`: 바뀐 파일 → 바뀐 타입 → 들어오는 간선 너비 우선, ADR-0013), 두 시점 비교(`compare.ts`: 두 그래프와 두 규칙 검사 → 생긴·사라진 타입, 패키지 간 의존과 그 안의 타입 의존 증감, 기준 시점의 위반 키를 기준선처럼 대조한 새 위반·사라진 항목과 통째로 사라진 위반, ADR-0018). Java를 모른다.
- `src/core/output/`: LLM용 출력 계층(ADR-0007). `render.ts`가 묶음 문서를 예산 안에 배치하고(개요·생략 안내·진단 요약·커서), 뷰가 분석 결과를 묶음 문서로 바꾼다: `graph-view.ts`(의존 그래프. 나가는·들어오는 방향과 진단 목록, ADR-0011. 테스트 소스의 타입이 있으면 첫 줄에 그 수, ADR-0019), `violation-view.ts`(규칙 위반, 규칙 파일 없음·오류, ADR-0010. 기준선이 있으면 새 위반만, `baseline="all"`이면 동결된 것도 표시와 함께, 낡은 항목 알림, ADR-0016. 맞는 클래스가 없는 selector는 낡은 예외·항목보다 앞에 알린다, ADR-0021), `impact-view.ts`(변경 영향: 직접 → 테스트 → 간접, ADR-0013), `hook-view.ts`(hook 보고: 바뀐 타입의 위반 고르기와 4,000자 자체 배치, ADR-0014. 규칙 묶음은 `violation-view.ts`의 `ruleGroups`를 함께 쓴다), `compare-view.ts`(두 시점 비교: 새 위반 → 사라진 항목 → 패키지 의존 → 타입 → 양쪽에 있는 패키지 의존 안의 증감, git 실패별 안내, ADR-0018. 커서에 비교한 커밋을 담고, 그 커밋을 다시 쓸 때는 첫 줄에 알린다. 쪽마다 같은 그룹이어야 커서 지문이 맞으므로 쪽에 따라 달라지는 안내는 첫 줄에 둔다. 글과 그림이 함께 쓰는 고르기는 `selectChanges`), `compare-picture.ts`(같은 비교를 사람이 볼 그림의 데이터로 바꾼다. 상한은 `PICTURE_LIMITS`, ADR-0023). 뷰가 함께 쓰는 조각과 커서·매개변수 처리는 `common.ts`. MCP 타입을 쓰지 않고 `{ ok, text }`를 낸다.
- `src/core/rules/`: 규칙 엔진(ADR-0003, ADR-0009). `config.ts`가 `blueprint.yml`을 `yaml`로 읽어 줄·키 경로가 붙은 문제를 모두 모으고, `pattern.ts`가 패키지·이름·경로 패턴을, `engine.ts`가 그래프 위에서 4종 규칙·unassigned·ignore를 판정해 정렬된 데이터를 내고(켜진 규칙이 쓰는데 맞는 클래스가 없는 레이어·모듈·`forbidden.from`은 `unmatchedSelectors`로 알리고, 타입이 없는 `basePackage`는 설정 오류다. 비교에서는 기준 시점과, 그 클래스가 모두 비교에서 뺀 서브모듈 안에 있는 지금 쪽만 `allowEmptyBasePackage`로 넘어간다, ADR-0021), `scope.ts`가 `sourceRoots`·`exclude`로 분석할 파일을 고르고(`filterScope`는 판정 없이 거르기만, ADR-0018 기준 시점용), 테스트 소스의 경로 규칙(`isTestSource`)을 둔다. `baseline.ts`는 기준선(ADR-0016)의 키 계산, 위반과의 대조(새 위반·동결·낡은 항목), `blueprint-baseline.json`의 해석과 직렬화다(순수 함수). 레이어의 `annotations`는 노드의 `markers`(타입 선언 자체의 어노테이션)와 비교한다.
- `src/lang/java/`: Java 어댑터. web-tree-sitter 파싱(`parser.ts`, 트리는 이 파일 밖으로 나가지 않음), 사실 추출(`extract.ts`), 이름 해석과 그래프 생성(`analyze.ts`). `test` 표시가 붙은 소스의 타입은 테스트가 아닌 파일의 해석 후보가 아니다(ADR-0013). `facts-store.ts`는 분석 캐시(ADR-0017)의 Java 쪽이다: 사실 저장소 인터페이스, 내용 해시, 저장 형태(`nestedTypes`는 배열), 지문(문법·런타임·parser·extract·facts-store). `analyzeJavaSources`는 저장소를 선택 인자로 받고, 파일에 속한 것을 사실 객체가 아니라 목록의 위치로 붙든다(같은 내용의 파일은 사실 객체를 나눠 쓴다). 사실은 읽기 전용이다. 지문에 든 세 모듈이 실행 중에 가져오는 모듈은 `test/cache.test.ts`가 검사한다.
- `src/project.ts`: 디렉터리에서 `.java`만 모아 분석. `analyzeProject`는 루트의 `blueprint.yml`을 먼저 읽고, 올바르면 그 범위의 파일만 분석한다(두 도구가 쓰는 입구, ADR-0010). `blueprint.yml`이 있으면 `blueprint-baseline.json`도 읽어 `baseline`에 담는다(쓰지는 않는다, ADR-0016). `selectJavaPaths`는 디렉터리 목록 함수 위에서 건너뛸 디렉터리 규칙을 적용하는 걸음이고, 파일 시스템(`listJavaFiles`)과 git 트리(ADR-0018)가 함께 쓴다. `analyzeImpactProject`는 그 범위에 테스트 소스를 더하고, 바뀐 파일 경로를 정규화·분류한다(영향 도구의 입구, ADR-0013). `loadProjectFiles`는 한 실행이 읽는 것(규칙, 기준선, 파일 목록, 내용)을 한 번씩만 읽어 두 분석에 넘긴다(hook 보고, ADR-0017 6a). `src/index.ts`: 공개 API.
- `src/cache.ts`: 디스크 분석 캐시(ADR-0017). `.blueprint/cache/java-facts.json`(스스로 무시하는 `.gitignore`와 함께)을 첫 사용 때 읽고, `save`에서 디스크와 합치고 7일 정리한 뒤 임시 파일 + 이름 바꾸기로 쓴다. 쓰기 실패는 콜백으로만 알리고, 그 뒤로 그 프로세스는 디스크에 쓰지 않는다(메모리에서만 정리). 쓰기 뒤에는 한 시간 넘은 임시 파일을 지운다. `openAnalysisCache`는 `BLUEPRINT_CACHE=off`이거나 지문이 없으면 메모리에만 두는 캐시(같은 7일 정리)를 준다. 라이브러리 함수는 저장소를 받지 않으면 캐시를 쓰지 않고, 어댑터의 진입점(`mcp/main.ts`, `hook/main.ts`, `cli/main.ts`)만 연다. fixture에서 진입점을 띄우는 테스트는 `BLUEPRINT_CACHE=off`를 준다.
- `src/git.ts`: `compare_architecture`의 git 읽기(ADR-0018). `rev-parse`·`merge-base`·`ls-tree`·`cat-file --batch` 네 명령만, 셸 없이, `--no-lazy-fetch`와 `-C 루트`, 루트가 아닌 cwd, 저장소를 바꾸는 `GIT_*` 환경 변수를 지우고 `LC_ALL=C`로 실행한다. 실패는 `GitFailure`의 종류(git 없음, 오래된 git, 저장소 아님, safe.directory, HEAD 없음, 모르는 기준, 얕은 클론, 무관한 이력, 없는 객체 등)로 분류한다. MCP도 Java도 모른다.
- `src/compare.ts`: `compare_architecture`의 입구. 기준 시점의 파일은 git 트리에 `selectJavaPaths`와 `filterScope`(범위 판정 없이 거르기만)를 적용해 고르고, 범위를 쓸지는 현재 쪽이 정한다. 기준 쪽 서브모듈 안의 경로는 양쪽에서 뺀다. 같은 사실 저장소를 쓴다.
- `src/change-report.ts`: hook의 분석 입구. 루트와 바뀐 파일 목록 → 보고 텍스트(또는 없음). 에이전트를 모른다(ADR-0014).
- `src/hook/`: Claude Code hook 어댑터(ADR-0014). `claude.ts`가 hook 입력 파싱, 세션별 기록 파일(임시 디렉터리), `stop_hook_active`, 출력 JSON을 맡고, `main.ts`가 `record`·`report [--root DIR]` 명령이다. 실패해도 exit 0과 stderr 한 줄로 끝나 에이전트를 막지 않는다. MCP SDK·zod·`src/mcp/`를 쓰지 않고, `src/hook/` 밖에서는 이 디렉터리를 가져오지 않는다(`test/mcp.test.ts`가 검사).
- `src/cli/`: 명령행 어댑터(ADR-0016). `main.ts`가 `baseline [--root DIR]`를 받아 `baseline.ts`가 `blueprint-baseline.json`을 쓴다. 이 파일을 쓰는 곳은 여기뿐이다. MCP SDK·zod·hook을 쓰지 않고, `src/cli/` 밖에서는 이 디렉터리를 가져오지 않는다(`test/mcp.test.ts`가 검사).
- `src/mcp/`: MCP 어댑터(ADR-0008). `server.ts`가 도구를 등록하고 출력 계층의 `{ ok, text }`를 MCP 결과로 바꾸며, `main.ts`가 시작 인자로 받은 루트 하나를 stdio로 서비스한다(전송 오류는 `log.ts`가 한 줄·길이 상한으로 stderr에 남긴다). MCP SDK와 zod는 이 디렉터리에서만 쓴다(`test/mcp.test.ts`가 의존 방향을 검사). `compare-app.ts`가 `compare_architecture`의 MCP Apps 화면(ADR-0023)을 `ui://` 리소스로 내고, 그림 데이터는 결과의 `_meta`로만 보낸다(글 결과는 그대로).
- `views/compare.html`: 그 화면이다. 빌드 없이 그대로 배포하는 파일 하나이고, 외부로 아무것도 요청하지 않으며, 프로젝트에서 온 이름은 글자로만 넣는다. 호스트와의 메시지는 직접 쓰고, `test/compare-app.test.ts`가 공식 구현(`@modelcontextprotocol/ext-apps`, 개발 의존성)을 상대로 검사한다.
- `grammars/`: 저장소에 포함한 문법 `.wasm` (ADR-0004). 갱신은 `npm run grammar:update -- <버전>`.
- `npm test`(엔진, Node의 TS 실행), `npm run typecheck`, `npm run build`, `npm run test:hooks`.
- `.github/workflows/ci.yml`: PR과 main에서 typecheck, build, `npm test`, `test:hooks`를 Windows·Linux·macOS(Node 24)와 Linux(Node 22.18.0, `engines`의 최소 버전)에서 돌린다. 액션은 커밋 SHA로 고정한다.
- npm 패키지 이름은 `java-blueprint-mcp`다(ADR-0022. `blue-print-mcp`는 npm의 `blueprint-mcp`와 부호만 달라 쓸 수 없다). `bin`은 MCP 서버 하나이고, `baseline`과 hook은 전역 설치한 파일을 `node`로 실행한다. 배포는 사람이 `npm publish`로 하고, `prepublishOnly`가 `dist/`를 새로 만들어 모두 검사한다.
- `npm run bench`: `bench/projects.local.json`(gitignore)에 적은 로컬 프로젝트로 벤치마크 (ADR-0005). 출력과 문서에는 A·B·C로만 적는다.

## 테스트

- 분석기 테스트는 `fixtures/` 아래 **작은 Java 프로젝트**(의도적으로 위반·순환을 심어 둔 것)와 기대 결과로 검증한다.
- 기대 결과는 분석기 출력을 복사하지 말고 손으로 적는다. 새 해석 규칙에는 그 규칙을 지워 보면 실패하는 케이스를 둔다.
- 버그를 고칠 때는 그 버그를 재현하는 fixture나 테스트를 먼저 추가한다.

## 브랜치와 PR

- **main에 직접 커밋·push하지 않는다.** 모든 변경은 `<type>/<kebab-case-설명>` 브랜치 → PR → 리뷰를 거친다.
- 흐름은 `/pr` 스킬을 따른다: 브랜치 생성 → 커밋 → push → PR 생성 → `pr-reviewer` 서브 에이전트 리뷰 → 머지.
- **리뷰어가 CLEAN(필수 수정 없음)을 주면 그 라운드에서 끝내고 squash 머지한다.** 3라운드는 상한일 뿐 매번 채우지 않는다.
- 3라운드 뒤에도 필수 수정이 남으면 머지하지 않고 사용자에게 넘긴다.
- 리뷰 결과는 PR 코멘트로 남긴다. 같은 계정이라 승인·변경 요청은 불가하므로 `--comment`로 게시하고, 첫 줄 마커 `<!-- pr-reviewer round:N verdict:CLEAN|CHANGES_NEEDED -->`로 판정을 기록한다.
- 머지는 `guard-git` hook이 확인한다: `Kyoungwoong` 계정의 최신 `pr-reviewer` 리뷰가 CLEAN이고 그 리뷰가 PR의 현재 head 커밋을 대상으로 했을 때만, `gh pr merge <번호> --squash --match-head-commit <sha>` 형태로 허용된다. 다른 계정의 리뷰는 무시한다.

## 커밋 작성자

- 이 저장소의 커밋 작성자는 **`Kyoungwoong <43193280+Kyoungwoong@users.noreply.github.com>`만** 허용한다. 전역 git 설정(회사 계정 등)이 섞이지 않도록 저장소 로컬 설정을 쓴다:
  `git config --local user.name "Kyoungwoong" && git config --local user.email "43193280+Kyoungwoong@users.noreply.github.com"`
- `--author`, `-c user.*`/`author.*`/`committer.*`, `GIT_AUTHOR_*` 같은 작성자 덮어쓰기는 금지한다. `guard-git` hook이 `git var GIT_AUTHOR_IDENT`/`GIT_COMMITTER_IDENT`로 git이 실제로 쓸 작성자·커미터를 확인해 막는다.

## 컨벤션

- README: `README.md`는 영어(기본), `README.ko.md`는 한국어판이다. 무엇을 하는 도구인지와 어떻게 쓰는지만 짧게 쓰고, 자세한 동작은 `docs/usage.md`(영어)와 `docs/usage.ko.md`에 둔다. 한쪽 언어를 고치면 다른 쪽도 같은 PR에서 고친다. ADR 등 다른 문서는 한국어, 코드 식별자·코드 주석은 영어.
- 커밋 메시지: `type: 요약` (feat, fix, docs, refactor, test, chore). 본문은 한국어 가능.
- 커밋과 push는 사용자가 요청할 때만 한다. 사용자가 `/pr`을 호출하거나 "PR 올려줘"처럼 PR 생성을 요청하면, 그 요청에는 해당 PR의 리뷰 반영 커밋·push(최대 3라운드)와, 리뷰어가 CLEAN을 준 뒤의 머지까지 포함된 것으로 본다. 에이전트가 스스로 판단해 `/pr`을 시작하지는 않는다.

## 하네스 (`.claude/`)

- `hooks/guard-git.mjs` + `hooks/lib/git-policy.mjs`: main에서의 commit·merge·cherry-pick·revert, main으로의 push(`--all`/`--mirror` 포함), 다른 작성자로의 커밋, CLEAN 리뷰 없는 `gh pr merge`를 차단한다. 판정 로직은 `lib/git-policy.mjs`의 순수 함수다. 실수 방지용이며 보안 경계는 아니다.
  - 이 hook은 모든 Bash 호출에 걸리고 `onFailure: block`이다. hook 자체가 깨지면(문법 오류, 시간 초과) **모든 Bash 명령이 막힌다.** 이때는 Bash가 아닌 Edit 도구로 hook을 고치거나(Edit은 이 hook의 대상이 아니다), 사용자가 `.claude/settings.json`에서 해당 hook 항목을 잠시 빼서 복구한다.
- `hooks/guard-adr.mjs`: `Accepted` ADR을 수정하려 하면 사용자 확인을 요청한다.
- `hooks/post-edit-check.mjs`: 파일 수정 후 자동 검사.
  - ADR 파일 → `docs/adr/README.md` 목록에 등록됐는지 확인
  - `.claude/hooks/` 아래 `.mjs` → hook 테스트 전체 실행
  - `.ts` 파일 → `tsconfig.json`과 로컬 `tsc`가 있으면 타입체크 (툴체인 도입 전에는 건너뜀)
- hook 테스트 전체 실행: `node --test ".claude/hooks/*.test.mjs"`. hook의 버그를 고치면 재현 케이스를 테스트 표에 먼저 추가한다.
- `skills/adr/`: 새 ADR 작성 절차 (`/adr`)
- `skills/pr/`: 브랜치 → PR → 리뷰 → 머지 절차 (`/pr`)
- `agents/pr-reviewer.md`: PR을 리뷰하고 결과를 PR 코멘트로 게시하는 서브 에이전트. 코드를 수정하지 않는다.
- `.github/pull_request_template.md`: PR 본문 템플릿
