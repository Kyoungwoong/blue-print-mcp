package com.shop.order;

import com.shop.payment.PaymentService;
import org.springframework.stereotype.Service;

// Cycle: OrderService -> PaymentService -> OrderService (and order <-> payment at package level)
@Service
public class OrderService {
    private final PaymentService payments;

    public OrderService(PaymentService payments) {
        this.payments = payments;
    }

    public void pay(Order order) {
        payments.charge(order);
    }

    public void onPaid(Order order) {
    }
}
