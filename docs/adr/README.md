# Architecture Decision Records

이 프로젝트의 주요 설계 결정을 기록합니다. 작성 규칙은 [ADR-0001](0001-record-architecture-decisions.md)을, 새 ADR은 [`template.md`](template.md)를 복사해서 작성합니다.

| 번호 | 제목 | 상태 |
|---|---|---|
| [0001](0001-record-architecture-decisions.md) | 설계 결정을 ADR로 기록한다 | Accepted |
| [0002](0002-java-target-typescript-implementation.md) | 분석 대상은 Java, 구현 언어는 TypeScript | Accepted |
| [0003](0003-rule-file-format.md) | 아키텍처 규칙 파일 형식 (`blueprint.yml`) | Proposed |

## 작성 예정

- Java 파서 선택 (tree-sitter-java vs java-parser vs JVM 사이드카): 파싱 정확도·속도 벤치마크 포함
- 의존성 그래프 데이터 모델 (노드·간선 종류, 언어 중립성)
- LLM 친화적 출력 설계 (컨텍스트 예산, 요약 단위, 페이지네이션)
- Baseline(기존 위반 동결) 전략
