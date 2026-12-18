# ADR-0006: 의존성 그래프는 최상위 타입 단위 노드와 집계된 간선으로 표현한다

- **상태:** Accepted
- **날짜:** 2026-12-18

## 맥락 (Context)

Phase 1 엔진의 출력은 의존성 그래프다. 이 그래프 위에서 순환 탐지(Phase 1), 규칙 검사(ADR-0003, Phase 2), 변경 영향 분석(Phase 3)이 돌아간다. 그래서 그래프 모델은 뒤에 오는 모든 기능의 공통 데이터 형식이 되고, 나중에 바꾸기 어렵다.

제약:

- **언어 중립적이어야 한다** (CLAUDE.md, ADR-0002). Java 전용 개념(import 문법, 어노테이션, 패키지 선언)은 Java 어댑터 안에 두고, 그래프에는 결과만 담는다.
- **ADR-0003 규칙이 그대로 얹혀야 한다.** 레이어·모듈 규칙은 패키지 패턴(`..service..`)으로 노드를 분류한다. `forbidden` 규칙은 `org.springframework..` 같은 **분석 대상 밖 패키지**도 대상으로 할 수 있다.
- **출력은 LLM이 읽는다.** 위반을 설명하려면 "어느 파일 몇 번째 줄에서 의존하는가"가 필요하다. 하지만 참조 하나하나를 모두 담으면 큰 프로젝트에서 감당할 수 없다.
- **이름 해석은 불완전하다** (ADR-0004). 해석하지 못한 참조를 그래프와 섞으면 그래프를 믿을 수 없게 된다.

## 검토한 선택지 (Options)

### 1. 노드 단위

| 선택지 | 장점 | 단점 |
|---|---|---|
| a. 파일 | 가장 언어 중립적 | 규칙과 위반 설명은 타입 이름으로 하는데, 파일 경로를 다시 타입으로 바꿔야 함 |
| **b. 최상위 타입 (중첩 타입은 바깥 타입에 합침)** | 규칙(패키지 패턴 + 타입 이름)과 바로 맞음. Java에서는 대개 파일과 1:1 | 중첩 타입 사이의 의존은 보이지 않음 |
| c. 모든 타입 (중첩 포함) | 가장 세밀함 | 바깥·안쪽 타입은 서로 참조하는 게 보통이라 **의미 없는 순환이 대량으로 생김** |
| d. 패키지만 | 작고 요약에 좋음 | 클래스 단위 순환과 변경 영향을 잃음 |

**b를 고른다.** a는 쓰는 쪽에서 매번 변환해야 하고, c는 순환 탐지의 노이즈가 크다. d는 b에서 언제든 계산할 수 있으므로 **파생 뷰**로 제공한다.

### 2. 분석 대상 밖의 타입 (`java.util.List`, `org.springframework...`)

| 선택지 | 장점 | 단점 |
|---|---|---|
| a. 버린다 | 그래프가 작음 | `forbidden` 규칙("도메인은 Spring에 의존하지 않는다")을 검사할 수 없음 |
| **b. `origin: "external"` 노드로 넣는다** | 같은 간선 모델로 모든 규칙을 검사 | 노드 수가 늘어남 |
| c. 노드별 외부 참조 목록을 따로 둔다 | 소스 그래프가 깔끔함 | 규칙 엔진이 두 구조를 따로 다뤄야 함 |

**b를 고른다.** 외부 노드는 나가는 간선이 없어서 순환에 끼지 않는다. 외부 타입도 최상위 타입 단위로 합친다(`java.util.Map.Entry` → `java.util.Map`).

### 3. 간선

| 선택지 | 장점 | 단점 |
|---|---|---|
| a. (from, to) 쌍만 | 가장 작음 | 왜 의존하는지, 어디서 의존하는지 설명할 수 없음 |
| b. 참조마다 간선 하나 | 정보 손실 없음 | 큰 프로젝트에서 간선이 수십만 개 |
| **c. (from, to)마다 하나로 집계: 종류 집합 + 참조 횟수 + 위치 몇 개** | 설명에 필요한 정보를 상한 안에 담음 | 위치가 일부만 남음 |

**c를 고른다.** 간선 종류는 다음 넷이다:

- `import`: 가져오기 선언
- `inherits`: 상속·구현
- `annotation`: 어노테이션
- `uses`: 그 밖의 타입 사용 (필드, 매개변수, 생성, 정적 호출 등)

위치는 간선마다 처음 몇 개(상한 3)만 남기고, 전체 횟수는 `count`로 남긴다.

### 4. 해석하지 못한 참조

| 선택지 | 장점 | 단점 |
|---|---|---|
| a. 추측해서 노드로 만든다 | 그래프가 "완전해" 보임 | 틀린 간선이 섞여도 구별할 수 없음 |
| **b. 그래프에 넣지 않고 진단(diagnostic)으로 남긴다** | 그래프의 간선은 모두 근거가 있음. 해석률을 지표로 볼 수 있음 | 해석하지 못한 만큼 그래프가 비어 있음 |

**b를 고른다.** 진단에는 이유를 붙인다: `unresolved`(근거 없음), `ambiguous`(후보 둘 이상), `external-candidate`(분석 대상 밖 와일드카드로만 설명됨). 같은 진단 목록에 참조 밖의 문제도 담는다: `syntax-error`(문법 오류가 있는 파일, 분석은 계속함), `duplicate-type`(같은 id의 타입이 두 파일에 있음).

**예외: 약한 참조.** 어댑터는 문법상 타입인지 확실하지 않은 이름도 참조 후보로 낼 수 있다. Java에서는 식 안의 대문자 식별자(`Status.PAID`, `Util.call()`, `Foo::bar`)가 그렇다. 이것은 타입일 때가 많지만 변수일 수도 있다. 이런 **약한 참조**는 해석되면 `uses` 간선이 된다. 해석되지 않으면 진단도 통계도 남기지 않고 버린다. 진단으로 남기면 변수 이름이 미해석 참조로 쏟아져 해석률 지표를 믿을 수 없게 되기 때문이다. 그래서 "해석하지 못한 참조는 모두 진단에 있다"는 약한 참조를 뺀 참조에 대해서만 성립한다.

## 결정 (Decision)

```ts
interface DependencyGraph {
  nodes: TypeNode[];        // id 순 정렬
  edges: Dependency[];      // (from, to) 순 정렬
  diagnostics: Diagnostic[];
  stats: GraphStats;        // 파일 수, 해석/미해석 참조 수 등
}

interface TypeNode {
  id: string;               // 언어 어댑터가 정하는 전역 고유 이름. Java: FQCN
  name: string;             // 단순 이름
  namespace: string;        // 묶음 단위. Java: 패키지 ("" = 이름 없는 패키지)
  origin: "source" | "external";
  kind?: string;            // 어댑터가 정하는 종류 (Java: class, interface, enum, record, annotation)
  file?: string;            // source 노드만. 분석 루트 기준 상대 경로, "/" 구분
  line?: number;
}

interface Dependency {
  from: string;             // source 노드 id
  to: string;               // source 또는 external 노드 id. 자기 자신은 제외
  kinds: ("import" | "inherits" | "annotation" | "uses")[];
  count: number;
  locations: { file: string; line: number }[];  // 최대 3개
}

interface Diagnostic {
  code: "syntax-error" | "unresolved" | "ambiguous" | "external-candidate" | "duplicate-type";
  file: string;
  line: number;             // 같은 (code, file, name)이 여러 번이면 첫 위치
  message: string;          // 사람이 읽는 설명 (영어)
  name?: string;            // unresolved·ambiguous·external-candidate: 소스에 쓰인 이름 그대로
                            // duplicate-type: 겹친 타입의 id. syntax-error: 없음
  candidates?: string[];    // ambiguous일 때 후보
  count: number;            // 같은 (code, file, name)의 발생 횟수
}

interface GraphStats {
  files: number;
  filesWithSyntaxErrors: number;
  sourceTypes: number;
  externalTypes: number;
  edges: number;
  references: {             // 해석해야 했던 참조. 약한 참조(결정 4의 예외)는 세지 않음
    total: number;
    resolvedSource: number;
    resolvedExternal: number;
    unresolved: number;
    ambiguous: number;
    externalCandidate: number;
  };
}
```

- 그래프는 **JSON으로 그대로 직렬화 가능**한 배열·객체만 쓰고, 정렬 순서를 고정한다. 결과가 결정적이어야 스냅샷 테스트와 버전 비교(Phase 4)를 할 수 있다.
  - 노드: `id` 순
  - 간선: (`from`, `to`) 순. `kinds`는 `import`, `inherits`, `annotation`, `uses` 순
  - 진단: (`file`, `line`, `code`, `name`) 순
- 순환 탐지는 source 노드에 대해 Tarjan SCC로 한다. 크기 2 이상인 SCC를 순환으로 보고, 설명용으로 SCC 안의 구체적인 순환 경로 하나를 함께 준다.
- 패키지 단위 그래프는 노드를 `namespace`로 묶어 계산하는 파생 뷰다. 같은 함수로 패키지 단위 순환도 찾는다. 이 뷰는 source 노드만 묶고 외부 타입으로 가는 간선은 뺀다. 그래서 `forbidden` 규칙(ADR-0003)은 이 뷰가 아니라 타입 그래프에서 검사한다.

## 결과 (Consequences)

- 언어 어댑터의 책임이 분명해진다: 소스 파일 집합을 받아 `DependencyGraph`를 만든다. 이름 해석도 어댑터 안에서 끝난다. 그래프·SCC·규칙 엔진은 어댑터를 모른다.
- 중첩 타입 사이의 의존과 순환은 보이지 않는다. 타입이 자기 멤버·지역 타입을 참조하면 자기 자신으로 해석되어 간선이 생기지 않는다. 필요해지면 노드에 `members`를 붙이는 식으로 확장한다(새 ADR).
- `locations` 상한 때문에 "모든 참조 위치"는 그래프만으로 알 수 없다. 변경 영향 분석(Phase 3)에서 전체 위치가 필요하면 해당 파일만 다시 파싱한다.
- 외부 노드의 namespace는 이름 모양으로 추정한다(대문자로 시작하는 첫 세그먼트를 타입으로 본다). 관례를 어긴 패키지명에서는 틀릴 수 있다.
- 같은 id의 타입이 두 파일에 있으면(멀티 모듈, 생성 코드) 처음 것만 노드로 쓰고, 나머지 선언마다 `duplicate-type` 진단을 남긴다. "처음"은 어댑터에 넘긴 파일 순서이고, 디렉터리에서 수집할 때는 상대 경로 순이다. 무시된 선언 안의 참조는 간선·통계·진단 어디에도 들어가지 않는다. 멀티 모듈 처리는 ADR-0003의 열린 항목과 함께 다룬다.
