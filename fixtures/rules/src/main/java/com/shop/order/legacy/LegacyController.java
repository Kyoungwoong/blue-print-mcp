package com.shop.order.legacy;

import com.shop.order.repository.OrderRepository;
import org.springframework.web.bind.annotation.RestController;

// The same layer violation as OrderController, silenced by an ignore entry.
@RestController
public class LegacyController {
    private OrderRepository repository;
}
