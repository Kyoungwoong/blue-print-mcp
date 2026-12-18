package com.shop.payment;

import com.shop.common.Money;
import com.shop.order.Order;
import com.shop.order.OrderService;

public class PaymentService {
    private OrderService callback;

    public Money charge(Order order) {
        callback.onPaid(order);
        return new Money();
    }
}
