package com.shop.order.domain;

import jakarta.persistence.Entity;

// Violation (pure-domain, warning): the domain model depends on JPA.
@Entity
public class Order {
}
