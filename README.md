# blue-print-mcp

[English](README.en.md)

> Java 프로젝트의 **실제 소스코드**를 기준으로 아키텍처를 파악하고, 규칙 위반과 변경 영향을 AI 코딩 에이전트에게 알려주는 MCP 서버
>
> npm 패키지 이름은 **`java-blueprint-mcp`** 입니다. 이름이 비슷한 `blueprint-mcp`는 다른 프로젝트입니다.

**상태:** 계획한 로드맵(Phase 0–4)을 마쳤습니다. Phase 1의 핵심 엔진(Java 파싱 → 의존성 그래프 → 순환 탐지)은 라이브러리로 완성됐고, MCP 도구 `get_dependency_graph`, `detect_architecture_violation`, `analyze_change_impact`, `compare_architecture`를 stdio 서버로 제공하고, Claude Code hook으로 편집한 턴의 끝에 위반과 돌려 볼 테스트를 알려 줍니다. 규칙은 프로젝트 루트의 `blueprint.yml`에 씁니다.

---

## 해결하려는 문제

AI 에이전트와 함께 "바이브 코딩"으로 프로젝트를 키우다 보면 다음과 같은 일이 반복됩니다.

1. **AI가 기존 아키텍처 규칙을 무시한다.**
   Controller가 Repository를 바로 호출하거나, 도메인 계층이 JPA·Spring에 의존하는 코드를 아무렇지 않게 만든다. AI는 규칙을 "모르는" 것이지 "어기려는" 것이 아니다. 규칙을 알려줄 수단이 없다.
2. **프로젝트가 커질수록 전체 구조를 파악하기 어렵다.**
   사람도 AI도 컨텍스트 창 안에 프로젝트 전체를 담을 수 없다. 결국 일부 파일만 보고 판단한다.
3. **아키텍처 정의서와 실제 구현이 점점 달라진다.**
   문서는 한 번 쓰고 갱신되지 않는다. 문서를 믿을 수 없게 되면 아무도 읽지 않는다.
4. **어떤 기능을 고쳤을 때 영향이 어디까지 미치는지 알기 어렵다.**
   AI가 공통 클래스를 "살짝" 수정하면 영향 범위를 확인하지 않은 채 다음 작업으로 넘어간다.

### 왜 일반 CLI나 API가 아니라 MCP인가

의존성 분석이나 규칙 검사 자체는 ArchUnit, jdeps 같은 도구로도 할 수 있습니다. 다만 그 도구들은 **사람이 CI나 테스트에서 실행하는 사후 검증**입니다.

blue-print-mcp는 **AI 에이전트가 작업 루프 안에서 직접 호출**하는 것을 목표로 합니다.

```
 ┌─────────────── AI 에이전트의 작업 루프 ───────────────┐
 │                                                     │
 │  ① 코드를 쓰기 전   →  규칙·구조 조회 (어디에 무엇을 둘지)  │
 │  ② 코드를 쓴 직후   →  위반 탐지 (규칙을 어겼는지)        │
 │  ③ 수정을 마치기 전  →  영향 분석 (무엇이 깨질 수 있는지)   │
 │                                                     │
 └─────────────────────────────────────────────────────┘
```

따라서 사람이 읽는 리포트가 아니라 **LLM이 읽고 바로 행동할 수 있는 출력**을 설계하는 것이 핵심 과제입니다. 예를 들어 컨텍스트 예산 안에서 요약해야 하고, 위반 사유와 수정 방향을 함께 알려줘야 합니다.

---

## 시작하기

### 1. 준비

- Node.js 22.18 이상
- git (`compare_architecture`를 쓸 때만)

분석할 Java 프로젝트를 빌드할 필요는 없고, JDK도 필요 없습니다.

### 2. MCP 서버 등록

분석할 Java 프로젝트 디렉터리를 인자로 줍니다. 인자를 빼면 서버의 작업 디렉터리를 분석합니다. Claude Code라면 Java 프로젝트에서 다음을 실행합니다.

```sh
claude mcp add blue-print -- npx -y java-blueprint-mcp /path/to/java-project
```

처음에는 패키지를 받느라 연결이 몇 초 늦을 수 있습니다. `.mcp.json`에 직접 써도 됩니다. stdio 서버를 지원하는 다른 MCP 클라이언트도 같은 명령과 인자로 등록합니다.

```json
{
  "mcpServers": {
    "blue-print": {
      "command": "npx",
      "args": ["-y", "java-blueprint-mcp", "/path/to/java-project"]
    }
  }
}
```

### 3. 규칙 쓰기

규칙이 없어도 `get_dependency_graph`와 `analyze_change_impact`는 바로 쓸 수 있습니다. 규칙 위반을 찾으려면 Java 프로젝트 루트에 `blueprint.yml`을 둡니다. 다음은 레이어 넷과 규칙 둘로 된 예시입니다.

```yaml
version: 1

layers:
  presentation:   { packages: ["..controller.."] }
  application:    { packages: ["..service.."] }
  domain:         { packages: ["..domain.."] }
  infrastructure: { packages: ["..repository.."] }

rules:
  - id: layer-direction
    type: layers
    allow:                                      # 여기 적은 방향만 허용
      presentation:   [application]
      application:    [domain, infrastructure]
      infrastructure: [domain]
      domain:         []
    reason: Controllers reach business logic only through services.

  - id: no-package-cycles
    type: no-cycles
    level: package
    reason: Package cycles block module separation.
```

- `..service..`은 경로에 `service`라는 단계가 있는 패키지 전체이고, `com.example.order..`는 그 패키지와 하위 전체입니다.
- 규칙은 네 가지입니다: `layers`(레이어 사이의 방향), `modules`(업무 모듈 사이의 방향과 공개 패키지), `forbidden`(특정 패키지로의 의존 금지), `no-cycles`(순환 금지).
- 한 클래스가 두 레이어에 맞으면 설정 오류이고, 어느 레이어에도 맞지 않으면 경고로 알립니다.
- `reason`은 위반 결과에 그대로 실려, 에이전트가 고칠 방향을 아는 데 쓰입니다.

직접 쓰는 대신 에이전트에게 "이 프로젝트에 맞는 `blueprint.yml`을 만들어 줘"라고 시켜도 됩니다. 문법 전체는 [ADR-0003](docs/adr/0003-rule-file-format.md)에 있습니다.

### 4. 에이전트에게 묻기

"아키텍처 규칙 검사를 돌려 줘"라고 하면 에이전트가 `detect_architecture_violation`을 부르고, 위 규칙이라면 이런 결과를 받습니다.

```
Architecture check: 1 violation (1 error, 0 warnings) from 3 rules (2 without violations) on 4 source types.

## layer-direction [error] layers: 1 violation from 1 type. Controllers reach business logic only through services.
### presentation -> infrastructure (allowed: application)
- com.example.shop.order.controller.OrderController -> com.example.shop.order.repository.OrderRepository [import,uses] x2 (src/main/java/com/example/shop/order/controller/OrderController.java:3, :8)
```

이미 위반이 많은 프로젝트라면 [기준선](#기준선-기존-위반-동결)으로 지금 위반을 동결하고, 새로 생기는 위반만 볼 수 있습니다. 에이전트가 도구를 부르지 않아도 결과를 받게 하려면 [hook](#에이전트-hook-claude-code)을 붙입니다.

---

## 자세한 사용법

도구는 서버를 등록할 때 정한 디렉터리만 읽고, 다른 디렉터리의 경로를 매개변수로 받지 않습니다 ([ADR-0008](docs/adr/0008-mcp-server-adapter.md)).

그 디렉터리의 루트에 `blueprint.yml`이 있으면 규칙을 검사하고, **도구는 모두 `project.sourceRoots`와 `exclude` 범위의 `.java`만 분석합니다**(`analyze_change_impact`만 테스트 소스를 더합니다). 둘 다 쓰지 않으면 모든 깊이의 `src/main/java`(`**/src/main/java`)에서 테스트 소스(`**/src/test/**`)와 Gradle `buildSrc`를 뺀 범위이므로, 단일 모듈과 멀티 모듈 모두 그대로 동작합니다. `sourceRoots`나 `exclude`를 쓰면 그 범위가 그대로 쓰이고 기본 제외는 적용되지 않으니, 필요하면 함께 적습니다([ADR-0012](docs/adr/0012-default-source-roots.md)). 범위 안에 `.java`가 하나도 없거나, `.java`가 있는 디렉터리에 하나도 맞지 않는 `sourceRoots` 항목이 있으면 설정 오류로 알려 줍니다. 범위 밖에 `src/main/java`가 있으면 오류에 그 위치를 함께 씁니다. `blueprint.yml`이 없거나, 문법이나 범위에 문제가 있어 범위를 적용할 수 없으면 `get_dependency_graph`는 테스트 코드까지 루트 전체를 분석하고, 첫 줄에 그 수를 씁니다(예: `504 source types (172 in test code)`). `blueprint.yml`의 범위에 테스트를 넣은 때도 씁니다. 여기서 테스트로 세는 것은 `src/test/java`의 파일(아래 `analyze_change_impact`의 테스트 소스와 같은 기준)이고, `src/integrationTest/java`처럼 이름이 다른 폴더의 타입은 분석 범위에 있어도 이 수에는 들지 않습니다. 규칙 파일 문법은 [ADR-0003](docs/adr/0003-rule-file-format.md), 범위와 출력은 [ADR-0010](docs/adr/0010-detect-violation-tool.md)을 봅니다.

`analyze_change_impact`는 바뀐 파일 경로 목록(`git diff --name-only`의 출력 등)을 받아, 그 파일의 타입에 직접 의존하는 타입(위치 포함), 돌려 볼 테스트 타입, 더 멀리 닿는 타입(거리와 경유 타입)을 씁니다. 이 도구만 위 범위에 테스트 소스(경로에서 처음 나오는 `src/test/` 바로 뒤가 `java/`인 파일, `buildSrc` 제외)를 더해 분석하며, 테스트가 아닌 코드는 테스트 타입을 보지 않는 것으로 해석합니다. 영향은 타입 단위라서 타입의 어느 부분이 바뀌었든 의존하는 타입을 모두 씁니다([ADR-0013](docs/adr/0013-change-impact-tool.md)).

`compare_architecture`는 git 기준(`base`: 브랜치, 태그, 커밋)을 받아, 지금 브랜치가 그 기준에서 갈라진 시점(`base`와 `HEAD`의 merge-base)과 작업 트리(커밋하지 않은 수정 포함)를 비교합니다([ADR-0018](docs/adr/0018-compare-architecture.md)). 기준 시점은 저장해 두지 않고 부를 때 git에서 읽어 분석합니다.

- 새로 생긴 위반과 사라진 위반 항목(키는 기준선과 같습니다), 생기거나 사라진 패키지 간 의존(근거 타입 의존 최대 3개와 위치), 생기거나 사라진 타입, 양쪽에 있는 패키지 간 의존의 타입 의존 증감을 이 순서로 씁니다. 외부 라이브러리 의존은 비교하지 않습니다. 첫 줄에는 기준 시점에도 있던 위반의 수를 함께 씁니다. 사라진 항목은 순환이면 그 안의 의존마다 하나씩이라, 위반 수와 다르면 위반 수도 괄호 안에 씁니다.
- 두 시점 모두 **현재** `blueprint.yml`과 그 범위로 판정하고, 기준선 파일은 쓰지 않습니다. 기준 시점의 `blueprint.yml`이 달랐다면 그렇다고 알립니다. 현재 규칙을 기준 시점에 적용할 수 없으면(기준 시점에만 있던 타입이 두 레이어에 맞는 경우 등) 위반만 비교하지 않고 이유를 씁니다.
- git은 읽기만 합니다(`rev-parse`, `merge-base`, `ls-tree`, `cat-file`). 작업 트리, 인덱스, 브랜치를 건드리지 않고, partial clone에서도 객체를 내려받지 않습니다(`--no-lazy-fetch`. 이 옵션을 모르는 오래된 git이면 git을 올리라고 알립니다). 얕은 클론이라 공통 조상이 없으면 `git fetch --unshallow`를, partial clone에 기준 시점의 객체가 없으면 `git fetch --refetch --no-filter origin`을 안내합니다(필터 없이 이력 전체를 다시 받습니다. 그냥 `git fetch`로는 채워지지 않습니다).
- 기준 시점에 있던 서브모듈 안의 파일과 심볼릭 링크는 비교하지 않습니다. 브랜치에서 새로 추가한 서브모듈의 파일은 새 타입으로 나옵니다. 분석 루트가 저장소의 하위 디렉터리여도 됩니다.
- 커서에는 비교한 커밋이 들어 있어, 다음 쪽을 받는 사이 `base`가 움직여도 같은 커밋과 비교합니다(첫 줄에 알립니다). 커서와 함께 같은 `base`를 다시 줍니다.

### 규칙 파일이 코드와 어긋났을 때

패키지 이름이 바뀌었거나 패턴에 오타가 있으면, 그 레이어에 걸린 규칙은 검사할 것이 없어 늘 통과합니다. `detect_architecture_violation`은 이런 경우를 알려 줍니다([ADR-0021](docs/adr/0021-unmatched-selectors.md)).

- **맞는 클래스가 없는 레이어·모듈·`forbidden.from`의 selector:** 첫 줄에 수를 쓰고, "unmatched selectors"에 줄 번호와 패턴을 보여 줍니다. 위반으로 세지 않고 나머지 규칙은 그대로 검사합니다. 앞으로 만들 패키지를 미리 적어 둔 것이라면 그대로 두면 됩니다. 에이전트에게도 이름이 바뀌었거나 오타인 경우가 아니면 지우지 말고 사용자에게 물으라고 안내합니다. 꺼진 규칙만 쓰는 것은 알리지 않습니다.
- **타입이 하나도 없는 `basePackage`:** 검사할 것이 남지 않으므로 설정 오류입니다.
- `forbidden.to`에 직접 적은 패턴의 오타는 알 수 없습니다. 금지한 라이브러리를 아무도 쓰지 않는 정상 상태와 구별되지 않습니다. 여러 패턴 중 하나만 맞지 않는 것도 알리지 않습니다.
- hook과 `compare_architecture`는 빈 selector를 알리지 않습니다. 브랜치에서 패키지 이름을 바꾸고 `blueprint.yml`을 고치지 않으면, 비교에서 위반이 고쳐진 것처럼 보일 수 있습니다.

### 설계 문서와 대조하기

글로 쓴 설계 문서를 코드와 대조하는 도구는 따로 없습니다. 에이전트에게 "`docs/architecture.md`가 지금 코드와 맞는지 확인하고, 어긋난 곳을 근거와 함께 알려 줘"라고 시키면, 문서에 나온 패키지를 `get_dependency_graph`로 확인합니다. 계속 지켜야 하는 구조는 글보다 `blueprint.yml`에 규칙으로 적는 편이 낫습니다. `detect_architecture_violation`을 부를 때마다, 그리고 hook을 쓰면 에이전트가 고친 타입에 대해 코드와 대조합니다([ADR-0020](docs/adr/0020-drop-check-document-drift.md)).

### 기준선: 기존 위반 동결

규칙을 처음 도입한 프로젝트에는 이미 위반이 있습니다. 지금 위반을 기준선으로 동결하면, `detect_architecture_violation`과 hook은 그 뒤에 생긴 **새 위반만** 보여 줍니다([ADR-0016](docs/adr/0016-violation-baseline.md)).

```sh
npm install -g java-blueprint-mcp
node "$(npm root -g)/java-blueprint-mcp/dist/cli/main.js" baseline --root /path/to/java-project
```

- 루트에 `blueprint-baseline.json`을 씁니다. `blueprint.yml`과 함께 커밋합니다. 항목은 정렬해 한 줄에 하나씩 쓰므로 diff와 병합 충돌이 항목 단위로 보입니다.
- 명령은 전역으로 설치한 패키지의 파일을 `node`로 실행합니다(`npm root -g`가 설치된 위치를 출력합니다). `npx`로 부르는 명령은 MCP 서버뿐입니다([ADR-0022](docs/adr/0022-npm-package.md)).
- `--root`를 빼면 현재 디렉터리입니다. 다시 실행하면 파일을 새로 쓰고, 추가·제거한 항목 수를 출력합니다.
- `blueprint.yml`이 없거나 문제가 있으면 아무것도 쓰지 않고 0이 아닌 코드로 끝납니다.
- 키는 규칙이 판정한 단위입니다. 의존 위반은 타입 쌍, 레이어·모듈에 속하지 않은 클래스는 그 타입, 순환은 그 수준의 간선 하나하나입니다. 그래서 동결된 순환에 간선이 하나 더 생기면 새 위반이 되고, 새 간선에 `(new)`가 붙습니다. 패키지·모듈 순환은 패키지·모듈 쌍 단위라서, 이미 동결된 패키지 간선을 따라 타입 의존이 더 생겨도 새 위반이 아닙니다.
- `detect_architecture_violation`은 요약에 동결된 수를 적고, `baseline: "all"`이면 동결된 위반도 `(frozen)`을 붙여 보여 줍니다. 고쳐져서 맞는 위반이 없는 항목은 "stale baseline entries"로 알립니다. baseline 명령을 다시 실행하면 그 항목이 빠지지만, 그때 있는 새 위반도 함께 동결됩니다. 그 항목의 규칙이 맞는 클래스가 없는 selector를 쓰면, 위반이 남아 있는데도 고쳐진 것처럼 보일 수 있으므로 selector부터 확인하라고 씁니다.
- 파일을 읽지 못하면(JSON 오류, 모르는 `version`, 항목 형식 오류) 기준선 없이 모든 위반을 보여 주고, 그 이유를 한 줄로 알립니다.
- MCP 도구와 hook은 이 파일을 쓰지 않습니다. 동결은 사람이 정합니다.
- **이 명령을 에이전트에게 실행시키지 마세요**(권한 허용 목록에도 넣지 않습니다). 에이전트가 실행하면 방금 만든 위반까지 동결되어 보고에서 사라집니다. 막는 장치는 이 안내와 리뷰뿐이므로, PR에서 `blueprint-baseline.json`의 diff를 확인합니다.

### 에이전트 hook (Claude Code)

에이전트가 도구를 부르지 않아도, Java 파일을 편집한 턴의 끝에 결과를 받게 하는 hook입니다([ADR-0014](docs/adr/0014-agent-hook-integration.md)). 편집할 때마다(PostToolUse)는 `.java` 경로만 기록하고, 턴이 끝날 때(Stop) 지난 보고 뒤에 편집한 파일 전부로 한 번 분석합니다. 알릴 것이 있으면 에이전트가 한 번 더 이어 일하며 다음을 4,000자 안에서 받습니다.

- 바뀐 타입에서 출발하는 규칙 위반
- 돌려 볼 테스트
- 바뀐 타입마다의 직접 의존 수

위반, 테스트, 직접 의존이 모두 없으면 아무것도 하지 않습니다. 분석이 실패하거나 시간을 넘겨도 에이전트를 막지 않습니다.

패키지를 전역으로 설치하고(`npm install -g java-blueprint-mcp`), `.claude/settings.json`(또는 `~/.claude/settings.json`)에 추가합니다. `<npm root -g>`는 그 명령이 출력한 경로로 바꿉니다. Windows 경로도 `/`로 씁니다. `command`와 `args`로 쓰면 셸을 거치지 않아 Windows에서도 경로 인용 문제가 없습니다(`node`가 PATH에 있어야 합니다).

```json
{
  "hooks": {
    "PostToolUse": [
      {
        "matcher": "Edit|Write|MultiEdit",
        "hooks": [{ "type": "command", "command": "node", "args": ["<npm root -g>/java-blueprint-mcp/dist/hook/main.js", "record"], "timeout": 10 }]
      }
    ],
    "Stop": [
      {
        "hooks": [{ "type": "command", "command": "node", "args": ["<npm root -g>/java-blueprint-mcp/dist/hook/main.js", "report"], "timeout": 60 }]
      }
    ]
  }
}
```

- 분석 루트는 Claude Code의 프로젝트 디렉터리(`CLAUDE_PROJECT_DIR`)입니다. MCP 서버를 하위 디렉터리에 등록했다면 `report` 뒤에 `"--root", "/path/to/java-project"`를 더해 같은 디렉터리를 줍니다. 루트 밖 파일은 버립니다.
- 기록은 운영체제 임시 디렉터리의 `blue-print-hook/<세션>.txt`이고, 7일 지난 기록은 지웁니다.
- Bash(sed, `git checkout`, 포매터 등)로 바뀐 파일은 기록되지 않습니다.
- 기준선(`blueprint-baseline.json`)이 있으면 바뀐 타입의 새 위반만 알립니다. 없으면 바뀐 타입에 원래 있던 위반도 함께 알립니다.

### 분석 캐시

MCP 서버, hook, `baseline` 명령은 파일마다 파싱한 결과를 분석 루트의 `.blueprint/cache/java-facts.json`에 내용 해시로 저장해 두고, 내용이 바뀌지 않은 파일은 다시 파싱하지 않습니다([ADR-0017](docs/adr/0017-analysis-cache.md)).

- 결과는 캐시 없이 분석한 것과 같습니다. 캐시는 파싱만 건너뜁니다.
- `.blueprint/cache/`는 스스로를 git에서 빼는 `.gitignore`를 함께 만들므로, 프로젝트의 `.gitignore`를 고칠 필요가 없습니다.
- 문법, 파서 런타임, 파서·추출 코드가 바뀌면 캐시 전체를 버리고 다시 채웁니다. 7일 넘게 쓰이지 않은 항목은 지웁니다.
- 쓸 수 없는 디렉터리(읽기 전용 체크아웃 등)에서는 캐시 없이 동작합니다. 한 번 실패하면 그 프로세스는 다시 쓰지 않고, MCP 서버는 그 실패를 stderr에 한 줄 남깁니다. 서버를 다시 시작하면 다시 시도합니다.
- 끄려면 환경 변수 `BLUEPRINT_CACHE=off`를 줍니다. 그래도 한 번의 실행 안에서는 같은 파일을 두 번 파싱하지 않고, MCP 서버는 파싱 결과를 메모리에 둡니다.
- MCP 도구는 이 캐시를 쓰지만 `readOnlyHint: true`를 유지합니다. 소스, 규칙, 기준선처럼 사용자가 관리하는 파일은 바꾸지 않기 때문입니다.

---

## 제공하는 MCP Tool

| Tool | 기능 | 추가된 단계 |
|---|---|---|
| `get_dependency_graph` | 패키지·클래스 의존관계 조회 | Phase 2 (제공 중) |
| `detect_architecture_violation` | 사용자 정의 규칙 위반 탐지 | Phase 2 (제공 중) |
| `analyze_change_impact` | 바뀐 파일 목록에서 영향받는 타입과 돌려 볼 테스트 찾기 | Phase 3 (제공 중) |
| `compare_architecture` | git 기준(merge-base)과 작업 트리의 구조 비교 | Phase 4 (제공 중) |

---

## 기술적 고민거리

- Java 소스에 대한 AST 기반 정적 분석 (TypeScript에서 Java 파싱하기)
- 의존성 그래프 구축과 순환 참조 탐지 (SCC)
- Git diff 기반 증분 분석과 파일 해시 캐싱
- 버전 간 아키텍처 비교 (스냅샷을 저장하지 않고 git의 기준 시점을 그때 분석)
- 사용자 정의 아키텍처 규칙 엔진 (`blueprint.yml`)
- **LLM 친화적 출력 설계**: 수천 개 노드의 그래프를 컨텍스트 예산 안에 담는 방법

설계 결정은 [`docs/adr/`](docs/adr/)에 ADR로 기록합니다.

---

## 로드맵

- [x] **Phase 0**: 범위 결정, 저장소 구성, 규칙 파일 형식 설계
- [x] **Phase 1**: MCP 없이 핵심 엔진 구현 (Java 파싱 → 의존성 그래프 → 순환 탐지)
- [x] **Phase 2**: 최소 MCP 서버 (`get_dependency_graph`, `detect_architecture_violation`) + 도그푸딩
- [x] **Phase 3**: `analyze_change_impact`, 에이전트 hook 연동 + 도그푸딩
- [x] **Phase 4** ([ADR-0015](docs/adr/0015-phase4-scope.md)): 기준선(기존 위반 동결, [ADR-0016](docs/adr/0016-violation-baseline.md) 구현됨) → 분석 캐시(파일별 파싱 결과 재사용, [ADR-0017](docs/adr/0017-analysis-cache.md) 구현됨) → `compare_architecture`(git 기준 시점과 작업 트리 비교, [ADR-0018](docs/adr/0018-compare-architecture.md) 구현됨). `analyze_architecture`는 기존 도구로 충분해 만들지 않는다([ADR-0019](docs/adr/0019-drop-analyze-architecture.md))

처음 계획한 Phase 5(`check_document_drift`, 설계 문서와 구현의 불일치 확인)는 기존 도구로 충분해 만들지 않습니다([ADR-0020](docs/adr/0020-drop-check-document-drift.md)).

## 기술 스택

- 구현 언어: TypeScript (Node.js)
- 분석 대상: Java (Spring 프로젝트 우선)

## 개발

```sh
git clone https://github.com/Kyoungwoong/blue-print-mcp.git
cd blue-print-mcp
npm install
npm run build
npm run typecheck
npm test
npm run test:hooks
```

빌드한 서버는 `node dist/mcp/main.js /path/to/java-project`로 실행합니다. PR에서는 Windows, Linux, macOS에서 같은 검사가 돌아갑니다. 설계를 바꾸는 변경은 [`docs/adr/`](docs/adr/)의 관련 ADR을 먼저 봅니다.

## License

[MIT](LICENSE). 함께 넣은 Java 문법(`grammars/tree-sitter-java.wasm`)은 tree-sitter-java의 것이며, 그 MIT 라이선스 고지는 [`grammars/tree-sitter-java.LICENSE`](grammars/tree-sitter-java.LICENSE)에 있습니다.
