# ADR-0002: 분석 대상은 Java, 구현 언어는 TypeScript

- **상태:** Accepted
- **날짜:** 2026-12-18

## 맥락 (Context)

처음부터 여러 언어를 지원하면 파서·심볼 해석·규칙 표현이 모두 일반화되어야 해서 핵심 기능 검증이 늦어진다. 그래서 **분석 대상 언어 하나**와 **구현 언어 하나**를 먼저 정해야 한다.

## 검토한 선택지 (Options)

### 분석 대상

| 선택지 | 장점 | 단점 |
|---|---|---|
| **Java** | 패키지 = 디렉터리 구조라 경계가 명확함. 레이어드/헥사고날 아키텍처 규칙이 업계에 정착되어 있음(Controller→Service→Repository). 어노테이션(`@Service`, `@Entity`)으로 역할을 정적으로 식별 가능. 개발자 본인이 주로 쓰는 언어 | TS로 구현하면 이 저장소 자체를 도그푸딩할 수 없음 |
| TypeScript/JS | 구현 언어와 같아 도그푸딩이 쉬움 | 아키텍처 규칙이 프로젝트마다 제각각이라 규칙 엔진의 가치를 보여주기 어려움. dependency-cruiser 등 기존 도구가 강함 |
| Python | 사용자층이 넓음 | 동적 import 등으로 정적 분석의 정확도가 떨어짐 |

### 구현 언어

| 선택지 | 장점 | 단점 |
|---|---|---|
| **TypeScript** | MCP 공식 SDK 생태계가 가장 활발함. `npx`로 바로 설치·실행 가능해 MCP 서버 배포가 편함 | Java 파싱을 위해 별도 파서(tree-sitter 등)가 필요함. JDT나 JavaParser 같은 성숙한 Java 전용 도구를 바로 쓸 수 없음 |
| Java | JavaParser, Eclipse JDT로 심볼 해석까지 정확하게 가능 | JVM 기동 비용, 배포가 무거움. MCP 서버로 붙이는 경험이 TS보다 불편함 |

## 결정 (Decision)

- **분석 대상: Java** (Spring 기반 프로젝트를 1차 타깃으로 함)
- **구현 언어: TypeScript** (Node.js)

## 결과 (Consequences)

- **TypeScript에서 Java를 얼마나 정확하게 분석할 수 있는가**가 이 프로젝트의 첫 번째 기술 과제가 된다.
  - import 문만으로는 같은 패키지 참조, 와일드카드 import, FQCN 직접 사용, static import를 놓칠 수 있다.
  - 파서 선택(tree-sitter-java 등)은 별도 ADR에서 벤치마크와 함께 결정한다.
- 도그푸딩은 저장소 자체 대신 **실제 Java/Spring 프로젝트를 fixture로 사용**해서 한다.
- 다른 언어 지원은 규칙 엔진과 그래프 모델이 언어 중립적으로 설계되어 있을 때만 고려한다. 그래프 모델에 Java 전용 개념을 직접 박아 넣지 않도록 주의한다.
