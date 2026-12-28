---
id: console/knowledge/product-plan
title: "Knowledge Product Implementation Plan Rationale"
kind: feature
domain: console
capability: knowledge
feature: product-plan
owners:
  - ravi-console
status: draft
---

# Knowledge Product Implementation Plan Rationale

## Why Manual/Text Sources First

Manual notes and text/Markdown file sources prove the whole product loop without
depending on provider credentials, local OSS bridge behavior, or meeting import
state.

This gives us a deterministic E2E scenario for governance, retrieval, citation,
and revocation.

## Why Not Start With Provider Crawling

Provider crawling introduces OAuth scope, data volume, retention, redaction, and
user-owned delegation complexity before the canonical model is proven.

The Knowledge Plane must first prove it can safely hold and retrieve simple
project-scoped data.

## Why Not Start With AI Search

AI Search is useful but would hide too much of the product shape while the core
governance model is still being built.

P0 should keep Console-owned source, chunk, permission, retrieval run, and
citation records visible and testable.

## Why E2E Is A Phase, Not A Nice-To-Have

The highest-risk failure mode is a system that appears to search correctly but
leaks data across org/project/revocation boundaries.

The product is not ready until the E2E proves both successful retrieval and
negative authorization cases.
