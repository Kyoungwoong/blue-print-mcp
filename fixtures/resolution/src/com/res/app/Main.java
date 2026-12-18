package com.res.app;

import com.res.model.*;
import com.res.model.Outer.Inner;
import com.res.util.Strings;
import static com.res.util.Constants.MAX;
import java.util.List;
import java.util.Map;
import java.util.*;

public class Main<T> extends Base implements Runnable {
    private Customer customer;                 // on-demand import of a source package
    private List<T> items;                     // T is a type parameter
    private Inner inner;                       // nested type folds into com.res.model.Outer
    private com.res.audit.Auditor auditor;     // fully qualified source type
    private javax.sql.DataSource dataSource;   // fully qualified external type
    private Map.Entry<String, Integer> entry;  // nested external type folds into java.util.Map
    private Helper helper;                     // declared in this file: no edge
    private Mystery mystery;                   // only java.util.* could explain it

    @Deprecated
    public void run() {
        String s = Strings.trim("x");
        Status st = Status.ACTIVE;             // on-demand import, also used in an expression
        int n = Calculator.add(1, MAX);        // Calculator: unknown, but only a weak guess
    }

    static class Helper {
    }
}
