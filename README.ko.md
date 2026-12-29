# blue-print-mcp

[![npm](https://img.shields.io/npm/v/java-blueprint-mcp)](https://www.npmjs.com/package/java-blueprint-mcp)
[![CI](https://github.com/Kyoungwoong/blue-print-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/Kyoungwoong/blue-print-mcp/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

[English](README.md)

AI 코딩 에이전트에게 Java 프로젝트의 구조를 알려 주는 MCP 서버입니다. 무엇이 무엇에 의존하는지, 변경이 어떤 규칙을 어기는지, 어떤 테스트를 돌려야 하는지 알려 줍니다.

소스코드를 직접 읽으므로 빌드나 JDK가 필요 없습니다. npm 패키지 이름은 `java-blueprint-mcp`입니다.

## 도구

| 도구 | 하는 일 |
|---|---|
| `get_dependency_graph` | 패키지와 클래스 사이의 의존 관계를 보여 줍니다 |
| `detect_architecture_violation` | `blueprint.yml`에 쓴 규칙의 위반을 찾습니다 |
| `analyze_change_impact` | 바뀐 파일의 영향을 받는 타입과 돌려 볼 테스트를 알려 줍니다 |
| `compare_architecture` | 지금 코드를 브랜치, 태그, 커밋과 비교합니다 |

## 브랜치가 바꾼 구조를 그림으로 보기

에이전트에게 "`main`과 비교해서 구조가 어떻게 바뀌었어?"라고 물으면 그림으로 보여 줍니다. 새로 생기거나 사라진 패키지 의존이 나오고, 규칙을 어긴 의존은 빨간색으로 표시됩니다. 새로 생기거나 사라진 의존을 고르면 근거가 된 클래스가 보입니다.

![main 이후 바뀐 패키지 의존. 새 위반 2개는 빨간색, 새 의존은 파란색, 사라진 의존은 주황색 점선](https://raw.githubusercontent.com/Kyoungwoong/blue-print-mcp/main/docs/images/compare.png)

그림은 Claude 데스크톱 앱처럼 [MCP Apps](https://modelcontextprotocol.io/docs/extensions/apps)를 지원하는 클라이언트에서 나옵니다. 터미널의 Claude Code처럼 지원하지 않는 곳에서는 같은 비교를 글로 보여 줍니다.

## 시작하기

Node.js 22.18 이상이 필요합니다. `compare_architecture`에는 git도 필요합니다.

**Claude Code**

```sh
claude mcp add blue-print -- npx -y java-blueprint-mcp /path/to/java-project
```

**다른 MCP 클라이언트**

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

그다음 에이전트에게 이렇게 물어보세요.

- "이 프로젝트의 패키지 의존 관계를 보여 줘."
- "내가 바꾼 파일 때문에 어떤 테스트를 돌려야 해?"
- "`main`과 비교해서 구조가 어떻게 바뀌었어?"

## 아키텍처 규칙

규칙을 검사하려면 Java 프로젝트 루트에 `blueprint.yml`을 두세요. 에이전트에게 만들어 달라고 해도 됩니다.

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
    allow:                          # 여기 적은 방향만 허용
      presentation:   [application]
      application:    [domain, infrastructure]
      infrastructure: [domain]
      domain:         []
    reason: Controllers reach business logic only through services.
```

에이전트에게 규칙 검사를 부탁하면 위반마다 위치와 이유를 받습니다.

```
## layer-direction [error] layers: 1 violation from 1 type. Controllers reach business logic only through services.
### presentation -> infrastructure (allowed: application)
- com.example.shop.order.controller.OrderController -> com.example.shop.order.repository.OrderRepository [import,uses] x2 (src/main/java/com/example/shop/order/controller/OrderController.java:3, :8)
```

모듈 사이의 규칙, 패키지 금지, 순환 금지도 쓸 수 있습니다. [규칙](docs/usage.ko.md#규칙)을 참고하세요.

## 더 보기

- [기존 위반 동결](docs/usage.ko.md#기준선-기존-위반-동결): 새로 생긴 위반만 보기
- [Claude Code hook](docs/usage.ko.md#에이전트-hook-claude-code): Java 파일을 편집한 턴이 끝나면 위반과 테스트를 알려 주기
- [자세한 사용법](docs/usage.ko.md): 분석 범위, 비교, 캐시
- [설계 결정](docs/adr/README.md)

## 개발

```sh
npm install
npm run build
npm test
```

## 라이선스

[MIT](LICENSE). 함께 담은 Java 문법은 tree-sitter-java의 것이며 역시 [MIT](grammars/tree-sitter-java.LICENSE)입니다.
