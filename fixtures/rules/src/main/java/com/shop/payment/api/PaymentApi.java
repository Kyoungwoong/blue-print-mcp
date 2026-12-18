package com.shop.payment.api;

import com.shop.member.api.MemberApi;
import com.shop.payment.internal.PaymentGateway;

// The other half of the package cycle with com.shop.member.api.
public class PaymentApi {
    private MemberApi members;
    private PaymentGateway gateway;
}
