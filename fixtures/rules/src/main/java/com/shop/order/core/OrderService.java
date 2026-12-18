package com.shop.order.core;

import com.shop.member.api.MemberApi;
import com.shop.order.domain.Order;
import com.shop.order.repository.OrderRepository;
import com.shop.payment.internal.PaymentGateway;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

// In the application layer only through @Service: its package matches no layer pattern.
// Violation (module-boundary, not exposed): payment.internal is not the payment api.
@Service
public class OrderService {
    private OrderRepository repository;
    private MemberApi members;
    private PaymentGateway gateway;

    @Transactional
    public Order place() {
        return null;
    }
}
