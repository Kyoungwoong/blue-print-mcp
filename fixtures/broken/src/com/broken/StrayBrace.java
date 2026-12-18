package com.broken;

import com.broken.dep.Dependency;

// A stray brace before the class: tree-sitter puts the class inside a block, not at the top level.
{
public class StrayBrace {
    private Dependency dependency;
}
