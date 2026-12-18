package com.shop.order.repository;

import com.shop.order.domain.Order;

public interface OrderRepository {
    Order find(long id);
}
