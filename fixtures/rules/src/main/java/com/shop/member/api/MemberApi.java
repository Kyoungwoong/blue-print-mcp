package com.shop.member.api;

import com.shop.member.domain.Member;
import com.shop.payment.api.PaymentApi;

// Violation (module-boundary): member may not use payment. Also half of a package cycle.
public class MemberApi {
    private Member member;
    private PaymentApi payments;
}
