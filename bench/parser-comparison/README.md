# parser-comparison

[ADR-0004](../../docs/adr/0004-java-parser-web-tree-sitter.md)의 파서 비교를 다시 재는 스크립트. 엔진과 별개의 패키지다. 비교 대상인 `tree-sitter`(네이티브)와 `java-parser`가 엔진의 의존성에 섞이지 않게 하려는 것이다. 이 디렉터리에서 `npm install`을 하면 `tree-sitter`·`tree-sitter-java`의 네이티브 설치 스크립트가 실행된다.

```sh
cd bench/parser-comparison
npm install
node bench.mjs <java-project-dir>...      # 속도, 오류 파일 수, import 추출 교차 확인. 프로젝트는 A, B, C로만 출력
node robust.mjs [<java-project-dir>]      # 최신 문법, 깨진 코드, 큰 입력. 인자를 주면 java-parser가 거부한 파일을 찾는다
for i in 1 2 3 4 5 6 7; do node init.mjs wasm; done   # 초기화 시간 (native | wasm | java-parser)
```

결과를 문서에 남길 때는 ADR-0005의 익명 표기 규칙을 따른다.
