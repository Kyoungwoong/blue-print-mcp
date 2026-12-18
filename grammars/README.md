# grammars

Tree-sitter 문법 WASM 파일. 런타임 의존성에 네이티브 설치 단계를 두지 않으려고 저장소와 npm 패키지에 포함한다 ([ADR-0004](../docs/adr/0004-java-parser-web-tree-sitter.md)).

| 파일 | 출처 | 크기 | SHA-256 |
|---|---|---|---|
| `tree-sitter-java.wasm` | npm `tree-sitter-java@0.23.5` (MIT, `tree-sitter-java.LICENSE`) | 414641 B | `4fdeac4ca6ca089f06c6f7e562abcac1733cd465728cc7031ebb73c2019122c4` |

- 함께 쓰는 런타임: `web-tree-sitter@0.27.3`. 둘 중 하나를 바꾸면 `npm test`의 문법 로드 테스트로 ABI 호환을 확인한다.
- 갱신: `npm run grammar:update -- <버전>`. 이 파일도 함께 다시 생성된다.
