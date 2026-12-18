# Architecture Decision Records

이 프로젝트의 주요 설계 결정을 기록합니다. 작성 규칙은 [ADR-0001](0001-record-architecture-decisions.md)을, 새 ADR은 [`template.md`](template.md)를 복사해서 작성합니다.

| 번호 | 제목 | 상태 |
|---|---|---|
| [0001](0001-record-architecture-decisions.md) | 설계 결정을 ADR로 기록한다 | Accepted |
| [0002](0002-java-target-typescript-implementation.md) | 분석 대상은 Java, 구현 언어는 TypeScript | Accepted |
| [0003](0003-rule-file-format.md) | 아키텍처 규칙 파일 형식 (`blueprint.yml`) | Accepted |
| [0004](0004-java-parser-web-tree-sitter.md) | Java 파서로 web-tree-sitter(WASM)를 쓴다 | Accepted |
| [0005](0005-verification-with-real-projects.md) | 합성 fixture로 테스트하고, 로컬 실제 프로젝트로 벤치마크한다 | Accepted |
| [0006](0006-dependency-graph-model.md) | 의존성 그래프는 최상위 타입 단위 노드와 집계된 간선으로 표현한다 | Proposed |

## 작성 예정

- LLM 친화적 출력 설계 (컨텍스트 예산, 요약 단위, 페이지네이션)
- Baseline(기존 위반 동결) 전략
