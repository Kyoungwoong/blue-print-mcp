package com.shop.order.controller;

import com.shop.order.core.OrderService;
import com.shop.order.repository.OrderRepository;
import org.springframework.web.bind.annotation.RestController;

// Violation (layer-direction): a controller reaching the repository directly.
@RestController
public class OrderController {
    private final OrderService service;
    private final OrderRepository repository;

    public OrderController(OrderService service, OrderRepository repository) {
        this.service = service;
        this.repository = repository;
    }
}
