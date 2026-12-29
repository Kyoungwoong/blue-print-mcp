# Architecture Decision Records

이 프로젝트의 주요 설계 결정을 기록합니다. 작성 규칙은 [ADR-0001](0001-record-architecture-decisions.md)을, 새 ADR은 [`template.md`](template.md)를 복사해서 작성합니다.

| 번호 | 제목 | 상태 |
|---|---|---|
| [0001](0001-record-architecture-decisions.md) | 설계 결정을 ADR로 기록한다 | Accepted |
| [0002](0002-java-target-typescript-implementation.md) | 분석 대상은 Java, 구현 언어는 TypeScript | Accepted |
| [0003](0003-rule-file-format.md) | 아키텍처 규칙 파일 형식 (`blueprint.yml`) | Accepted (일부 [0012](0012-default-source-roots.md), [0019](0019-drop-analyze-architecture.md)로 대체) |
| [0004](0004-java-parser-web-tree-sitter.md) | Java 파서로 web-tree-sitter(WASM)를 쓴다 | Accepted |
| [0005](0005-verification-with-real-projects.md) | 합성 fixture로 테스트하고, 로컬 실제 프로젝트로 벤치마크한다 | Accepted |
| [0006](0006-dependency-graph-model.md) | 의존성 그래프는 최상위 타입 단위 노드와 집계된 간선으로 표현한다 | Accepted |
| [0007](0007-llm-facing-output.md) | 도구 출력은 요약 우선의 텍스트로, 문자 예산 안에서 좁혀 보기로 나눈다 | Accepted (일부 [0011](0011-output-revisions-from-dogfooding.md)로 대체) |
| [0008](0008-mcp-server-adapter.md) | MCP 서버는 v2 SDK의 stdio 어댑터로, 분석 루트는 서버 시작 때 정한다 | Accepted (일부 [0011](0011-output-revisions-from-dogfooding.md), [0017](0017-analysis-cache.md), [0022](0022-npm-package.md)로 대체) |
| [0009](0009-rule-engine.md) | 규칙 엔진은 `blueprint.yml`을 위치가 붙은 오류로 검증하고, 타입 선언의 표지를 그래프에 더한다 | Accepted (일부 [0012](0012-default-source-roots.md)로 대체) |
| [0010](0010-detect-violation-tool.md) | `detect_architecture_violation`은 규칙별로 묶은 위반을 내고, 규칙 파일의 분석 범위를 두 도구에 함께 적용한다 | Accepted (일부 [0011](0011-output-revisions-from-dogfooding.md)로 대체) |
| [0011](0011-output-revisions-from-dogfooding.md) | 도그푸딩 결과로 출력을 고친다: 예산 상한을 낮추고, 들어오는 의존 보기를 더하고, 위반 출력의 진단 요약을 줄인다 | Accepted |
| [0012](0012-default-source-roots.md) | 기본 분석 범위를 모든 깊이의 `src/main/java`로 넓히고, 테스트 디렉터리와 `buildSrc`를 기본으로 뺀다 | Accepted |
| [0013](0013-change-impact-tool.md) | `analyze_change_impact`는 변경된 파일 목록을 받아, 그 파일의 타입에 의존하는 타입과 테스트를 들어오는 간선으로 찾는다 | Accepted |
| [0014](0014-agent-hook-integration.md) | 에이전트 hook은 편집한 Java 파일을 기록해 두고 턴 끝에 한 번 분석해, 바뀐 타입의 위반과 돌려 볼 테스트를 돌려준다 | Accepted |
| [0015](0015-phase4-scope.md) | Phase 4는 기준선 → 분석 캐시 → 스냅샷 비교 순서로 하고, 증분 분석은 파일별 파싱 결과의 재사용으로 한정한다 | Accepted (일부 [0020](0020-drop-check-document-drift.md)으로 대체) |
| [0016](0016-violation-baseline.md) | 기준선은 규칙이 판정한 단위의 키(의존은 타입 쌍, 순환은 그 수준의 간선)로 기존 위반을 `blueprint-baseline.json`에 동결하고, 사람이 CLI로 만들며, 도구와 hook은 새 위반만 보여 준다 | Accepted |
| [0017](0017-analysis-cache.md) | 분석 캐시는 파일별 추출 사실을 내용 해시로 `.blueprint/cache/`의 파일 하나에 담고, 파서·문법·추출기의 지문으로 무효화하며, 한 실행 안에서는 파일을 한 번만 읽고 파싱한다 | Accepted |
| [0018](0018-compare-architecture.md) | `compare_architecture`는 git 기준 시점(merge-base)을 그때 분석해 지금 작업 트리와 비교하고, 생기거나 사라진 패키지 의존·타입·위반을 지금 규칙으로 돌려준다. 스냅샷 파일은 만들지 않는다 | Accepted |
| [0019](0019-drop-analyze-architecture.md) | `analyze_architecture`는 만들지 않는다. 프로젝트 요약은 기존 도구로 충분하므로 Phase 4는 `compare_architecture`로 끝낸다 | Accepted (일부 [0020](0020-drop-check-document-drift.md)으로 대체) |
| [0020](0020-drop-check-document-drift.md) | `check_document_drift`는 만들지 않는다. 글로 쓴 문서는 에이전트가 기존 도구로 대조하고, 계속 지킬 내용은 `blueprint.yml`에 적는다 | Accepted |
| [0021](0021-unmatched-selectors.md) | 맞는 클래스가 하나도 없는 레이어·모듈·`forbidden.from`은 위반 검사 결과에 안내로 알리고, 아무 타입도 없는 `basePackage`는 설정 오류로 본다 | Accepted |
| [0022](0022-npm-package.md) | npm에는 `java-blueprint-mcp`라는 이름으로 배포하고, 실행 명령은 MCP 서버 하나만 둔다 | Accepted |
| [0023](0023-compare-view.md) | `compare_architecture`에 MCP Apps 화면을 붙인다. 바뀐 패키지 의존만 두 열로 그리고, 데이터는 `_meta`로 보내며, 글 결과는 그대로 둔다 | Proposed |
