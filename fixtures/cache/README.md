# fixtures/cache

분석 캐시(ADR-0017)의 테스트용 프로젝트. 캐시가 있어도 결과가 캐시 없이 분석한 것과 같아야 하는 경우들을 담는다.

- `web/OrderPage.java`: `import com.shop.order.Order.*`로 중첩 타입 `Line`을 쓴다. 저장된 사실의 `nestedTypes`가 `Set`으로 되살아나야 `Order`로 해석된다.
- `order/Basket.java`와 `order/copy/Basket.java`: 내용이 같은 main 파일 둘. 두 번째는 `duplicate-type`이고 간선을 만들지 않는다.
- `order/Probe.java`(main)와 `src/test/.../order/Probe.java`(test): 내용이 같다. main 쪽은 테스트 전용 `Fake`를 보지 못한다(ADR-0013).
- `order/Broken.java`: 문법 오류.
