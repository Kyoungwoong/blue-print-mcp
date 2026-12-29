# blue-print-mcp

[![npm](https://img.shields.io/npm/v/java-blueprint-mcp)](https://www.npmjs.com/package/java-blueprint-mcp)
[![CI](https://github.com/Kyoungwoong/blue-print-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/Kyoungwoong/blue-print-mcp/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

[한국어](README.ko.md)

An MCP server that shows AI coding agents the architecture of your Java project: what depends on what, which of your rules a change breaks, and which tests to run.

It reads the source directly, so you don't need a build or a JDK. The npm package is `java-blueprint-mcp`.

## Tools

| Tool | What it does |
|---|---|
| `get_dependency_graph` | Shows dependencies between packages and classes |
| `detect_architecture_violation` | Finds violations of the rules in `blueprint.yml` |
| `analyze_change_impact` | Lists the types affected by changed files, and the tests to run |
| `compare_architecture` | Compares the current code with a branch, tag or commit |

## See what a branch changes

Ask your agent "How has the architecture changed since `main`?" and see it as a picture: new and removed package dependencies, with the ones that break your rules in red. Select a new or removed one to see the classes behind it.

![Package dependencies that changed since main: two new violations in red, new dependencies in blue, one removed dependency as a dashed orange line](https://raw.githubusercontent.com/Kyoungwoong/blue-print-mcp/main/docs/images/compare.png)

The picture appears in clients that support [MCP Apps](https://modelcontextprotocol.io/docs/extensions/apps), such as the Claude desktop app. Elsewhere, for example in Claude Code in a terminal, you get the same comparison as text.

## Getting started

You need Node.js 22.18 or later. `compare_architecture` also needs git.

**Claude Code**

```sh
claude mcp add blue-print -- npx -y java-blueprint-mcp /path/to/java-project
```

**Other MCP clients**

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

Then ask your agent something like:

- "Show me the package dependencies of this project."
- "Which tests should I run for the files I changed?"
- "How has the architecture changed since `main`?"

## Architecture rules

To check rules, add a `blueprint.yml` to the root of your Java project, or ask your agent to write one.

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
    allow:                          # only these directions are allowed
      presentation:   [application]
      application:    [domain, infrastructure]
      infrastructure: [domain]
      domain:         []
    reason: Controllers reach business logic only through services.
```

Ask your agent to check the architecture rules, and it gets the location and the reason for each violation:

```
## layer-direction [error] layers: 1 violation from 1 type. Controllers reach business logic only through services.
### presentation -> infrastructure (allowed: application)
- com.example.shop.order.controller.OrderController -> com.example.shop.order.repository.OrderRepository [import,uses] x2 (src/main/java/com/example/shop/order/controller/OrderController.java:3, :8)
```

You can also set rules between modules, forbid packages, and forbid cycles. See [Rules](docs/usage.md#rules).

## More

- [Freeze existing violations](docs/usage.md#baseline-freezing-existing-violations) and report only new ones
- [Claude Code hook](docs/usage.md#agent-hook-claude-code) that reports violations and tests after each turn that edits Java files
- [Usage in detail](docs/usage.md): analysis scope, comparison and cache
- [Design decisions](docs/adr/README.md) (in Korean)

## Development

```sh
npm install
npm run build
npm test
```

## License

[MIT](LICENSE). The bundled Java grammar is from tree-sitter-java, also [MIT](grammars/tree-sitter-java.LICENSE).
