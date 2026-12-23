# ADR-0003: 아키텍처 규칙 파일 형식 (`blueprint.yml`)

- **상태:** Accepted (`project.sourceRoots`·`exclude`의 기본값은 [ADR-0012](0012-default-source-roots.md)로, 레이어 커버리지를 보여 주는 곳은 [ADR-0019](0019-drop-analyze-architecture.md)로 대체)
- **날짜:** 2026-12-18

## 맥락 (Context)

`detect_architecture_violation`, `analyze_change_impact`, `check_document_drift`가 모두 "이 프로젝트의 아키텍처는 이래야 한다"는 정의에 의존한다. 그래서 규칙 파일 형식은 엔진·출력·문서 비교 설계 전체의 기준점이 된다.

요구사항:

1. **사람이 쓰기 쉬워야 한다.** Java 개발자가 따로 배우지 않고 읽을 수 있어야 한다.
2. **AI가 읽고 따를 수 있어야 한다.** 규칙 파일 자체를 MCP Resource로 노출해서 에이전트가 코드를 쓰기 전에 읽게 한다. 그러려면 규칙마다 "왜"가 들어 있어야 한다.
3. **정적으로 검증 가능해야 한다.** 오타나 존재하지 않는 레이어 참조를 실행 전에 잡아야 한다.
4. **기존 프로젝트에 점진적으로 도입할 수 있어야 한다.** 이미 위반이 수백 개인 프로젝트에서도 쓸 수 있어야 한다.

## 검토한 선택지 (Options)

| 선택지 | 장점 | 단점 |
|---|---|---|
| **YAML + JSON Schema** | 주석 가능, 읽기 쉬움, 스키마로 에디터 자동완성·검증 가능, 언어 중립 | 들여쓰기 실수, 복잡한 조건 표현이 한계 |
| JSON | 파싱이 단순 | 주석 불가, 사람이 쓰기 불편 |
| TS 설정 파일 (`blueprint.config.ts`) | 표현력 무제한 | Java 프로젝트에 TS 파일을 두게 됨. 규칙이 코드가 되면 AI가 "읽고 이해"하기 어려움 |
| ArchUnit 규칙 재사용 | Java 생태계 표준 | JVM 필요. 규칙이 테스트 코드 안에 있어 MCP로 조회·설명할 수 없음 |

## 결정 (Decision, 제안)

**YAML 형식의 `blueprint.yml`을 프로젝트 루트에 두고, JSON Schema를 함께 제공한다.**

### 핵심 구조: "무엇인가(selector)"와 "무엇을 지켜야 하는가(rule)"를 분리

```
blueprint.yml
├── project   # 분석 범위
├── layers    # 수평 분할: 기술적 역할 (controller / service / domain ...)
├── modules   # 수직 분할: 비즈니스 경계 (order / member / payment ...)
├── rules     # layers·modules·패키지 사이의 제약
└── ignore    # 의도된 예외 (사유 필수)
```

레이어와 모듈을 분리하는 이유: 실무 Spring 프로젝트는 `order.controller`, `order.service`처럼 **두 축이 교차**한다. 한 축만 있으면 "Controller → Repository 금지"와 "order → payment 내부 클래스 직접 참조 금지"를 동시에 표현할 수 없다.

### 전체 예시

```yaml
# blueprint.yml
version: 1

project:
  sourceRoots: [src/main/java]        # 기본값. src/test/java는 기본 제외
  basePackage: com.example.shop
  exclude: ["**/generated/**"]

# ── 레이어: 기술적 역할 ─────────────────────────────
# 하나의 레이어 안에서 packages / annotations / classNames는 OR 조건
layers:
  presentation:
    packages: ["..controller.."]
    annotations: ["RestController", "Controller"]
  application:
    packages: ["..service.."]
    annotations: ["Service"]
  domain:
    packages: ["..domain.."]
  infrastructure:
    packages: ["..repository..", "..infra.."]
    classNames: ["*RepositoryImpl"]

# 어느 레이어·모듈에도 속하지 않는 프로젝트 클래스를 어떻게 보고할지
unassigned:
  severity: warning                    # off | warning | error

# ── 모듈: 비즈니스 경계 ────────────────────────────
modules:
  order:   { packages: ["com.example.shop.order.."] }
  member:  { packages: ["com.example.shop.member.."] }
  payment: { packages: ["com.example.shop.payment.."] }

# ── 규칙 ─────────────────────────────────────────
rules:
  - id: layer-direction
    type: layers
    # 나열한 방향만 허용 (기본 거부). 같은 레이어 내부 의존은 항상 허용
    allow:
      presentation:   [application]
      application:    [domain]
      infrastructure: [domain]
      domain:         []
    severity: error
    reason: >
      Controller는 Service를 통해서만 비즈니스 로직에 접근한다.
      Repository를 직접 호출하면 트랜잭션 경계와 도메인 규칙이 우회된다.

  - id: no-package-cycles
    type: no-cycles
    level: package                     # class | package | module
    severity: error
    reason: 패키지 순환은 모듈 분리와 테스트를 어렵게 만든다.

  - id: pure-domain
    type: forbidden
    from: { layer: domain }
    to:   { packages: ["org.springframework..", "jakarta.persistence.."] }
    severity: warning
    reason: 도메인 모델은 프레임워크에 독립적이어야 한다.

  - id: module-boundary
    type: modules
    allow:
      order:   [member, payment]
      payment: [member]
      member:  []
    expose: ["..api.."]                # 다른 모듈은 이 패키지에만 접근 가능
    severity: error
    reason: 다른 모듈의 내부 구현이 아니라 공개 API에만 의존한다.

# ── 예외: 의도된 위반만 등록하며 사유는 필수 ──────────────
ignore:
  - rule: layer-direction
    from: "com.example.shop.legacy.."
    reason: 레거시 패키지. 2027 Q1 리팩터링 예정
```

### 클래스 → 레이어·모듈 매핑 규칙

레이어와 모듈 각 축에서 프로젝트 클래스(`sourceRoots` 안의 클래스)는 다음 셋 중 하나가 된다. JDK나 외부 라이브러리 클래스는 매핑 대상이 아니며, `forbidden` 규칙의 `to`로만 다룬다.

| 매칭 결과 | 처리 |
|---|---|
| 정확히 1개 | 정상 |
| 2개 이상 | **설정 오류.** 분석을 시작하지 않고, 겹치는 selector와 해당 클래스를 보고한다 |
| 0개 | **unassigned.** `unassigned.severity`(기본 `warning`)로 보고한다 |

**여러 개에 매칭되면 설정 오류로 보는 이유:** 선언 순서 우선 같은 암묵적 규칙을 두면, 같은 코드가 설정 파일의 순서에 따라 다르게 판정된다. 사람도 AI도 규칙 파일만 읽고 결과를 예측할 수 있어야 한다.

**속하지 않은 클래스를 조용히 무시하지 않는 이유:** 무시하면 **규칙을 우회하는 구멍**이 생긴다. AI가 `order.helper` 같은 새 패키지를 만들고 그 안에서 Repository를 호출하면, 어느 레이어에도 속하지 않으니 `layers` 규칙에 걸리지 않는다. 바이브 코딩에서 가장 흔하게 일어날 일이 바로 "아무 레이어에도 없는 새 패키지 만들기"다.

동작 방식:

- unassigned 클래스에서 나가거나 들어오는 간선은 `layers` / `modules` 규칙으로 판정하지 않는다. 판정할 근거가 없기 때문이다. 대신 클래스 자체가 `unassigned-class` 위반으로 보고된다.
- `forbidden`, `no-cycles`는 레이어·모듈 소속과 무관하게 계속 적용된다.
- `util`, `common`, `config` 같은 공용 패키지는 `shared` 레이어처럼 **명시적으로 선언**하도록 유도한다. 결과에 "이 패키지를 레이어로 선언하라"는 힌트를 함께 담는다.
- `analyze_architecture`는 **레이어 커버리지**(레이어에 매핑된 클래스 비율)를 지표로 보여준다.
- 도입 초기에는 `off`나 `warning`으로 시작하고, 정리가 끝나면 `error`로 올리는 점진 도입이 가능하다.

### 패키지 패턴 문법

Java 개발자에게 익숙한 ArchUnit 스타일을 따른다.

| 패턴 | 의미 | 매칭 예 |
|---|---|---|
| `..service..` | 어디든 `service` 세그먼트를 포함 | `com.x.order.service`, `com.x.order.service.impl` |
| `com.x.order..` | `com.x.order`와 그 하위 전체 | `com.x.order`, `com.x.order.domain` |
| `com.x.*.api` | `*`는 정확히 한 세그먼트 | `com.x.order.api` (O), `com.x.a.b.api` (X) |

### MVP 규칙 타입 (4종)

| type | 표현하는 것 | 필요한 분석 |
|---|---|---|
| `layers` | 레이어 간 허용 방향 | 클래스 → 레이어 매핑 + 의존 간선 |
| `modules` | 모듈 간 허용 방향 + 공개 패키지 | 클래스 → 모듈 매핑 + 의존 간선 |
| `forbidden` | 특정 대상으로의 의존 금지 (외부 라이브러리 포함) | 의존 간선 |
| `no-cycles` | 지정한 수준에서 순환 금지 | SCC 탐지 |

모두 "**selector A → selector B 간선이 허용되는가**" 하나의 연산으로 환원된다. 그래서 엔진은 의존 간선 집합 위의 필터로 단순하게 구현할 수 있다.

### `reason` 필드: 규칙 파일이 프롬프트 역할도 한다

`reason`은 선택 항목이지만 강하게 권장한다. 위반 결과에 그대로 실려서 에이전트가 **스스로 고칠 수 있는 정보**가 된다.

```json
{
  "rule": "layer-direction",
  "severity": "error",
  "from": { "class": "com.example.shop.order.controller.OrderController", "layer": "presentation" },
  "to":   { "class": "com.example.shop.order.repository.OrderRepository", "layer": "infrastructure" },
  "location": "src/main/java/com/example/shop/order/controller/OrderController.java:23",
  "allowedTargets": ["application"],
  "reason": "Controller는 Service를 통해서만 비즈니스 로직에 접근한다. ..."
}
```

## 결과 (Consequences)

- 엔진의 기본 연산이 "클래스 → selector 매핑"과 "간선 허용 여부 판단"으로 정해진다. 그래프 모델과 규칙 엔진이 분리된다.
- `blueprint.yml` 자체를 MCP Resource로 노출하면, 에이전트가 코드를 **쓰기 전에** 규칙을 읽는 흐름이 생긴다.
- `check_document_drift`(Phase 5)의 비교 대상으로 이 파일을 "기계가 읽을 수 있는 설계 문서"로 활용할 수 있다.
- 표현력에 한계가 있다. "Service는 Service를 2단계 이상 호출하지 않는다" 같은 규칙은 표현할 수 없고, MVP 범위 밖으로 둔다.

## 해결한 질문

1. **한 클래스가 여러 레이어에 매칭되면?** → 설정 오류 (위 "매핑 규칙" 참고)
2. **어느 레이어에도 속하지 않는 클래스는?** → `unassigned` 위반으로 보고, 기본 `warning` (위 "매핑 규칙" 참고)

## 미결정 사항 (이후 ADR로 결정)

1. **selector 안의 AND 조건**: "`..service..` 패키지이면서 `@Service`인 클래스" 같은 조건이 필요한가?
2. **Baseline(위반 동결)**: 기존 위반을 `blueprint-baseline.json`에 동결하고 **새 위반만** 보고하는 기능. 레거시 도입에 필수이며 ArchUnit의 FreezingArchRule과 같은 개념이다. Phase 3 전후에 별도 ADR로 결정한다.
3. **테스트 코드 포함 여부**: `src/test/java`를 별도 규칙 세트로 다룰지.
4. **멀티 모듈 Gradle/Maven 프로젝트**: 빌드 모듈 경계를 `modules`에 자동으로 반영할지.
