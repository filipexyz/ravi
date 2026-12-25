---
id: console/knowledge/agent-tools
title: "Knowledge Agent Tools"
kind: feature
domain: console
capability: knowledge
feature: agent-tools
tags:
  - knowledge
  - agents
  - tools
  - retrieval
owners:
  - ravi-console
status: draft
normative: true
---

# Knowledge Agent Tools

## Intent

Agents should access Console Knowledge through narrow, governed tools.

The agent tool surface MUST make it easy to search org/project memory without
teaching agents to bypass Console policy or query index backends directly.

## Tool Classes

Initial tool classes SHOULD include:

- `knowledge.search`: retrieve governed chunks with citations;
- `knowledge.get_source`: inspect a source the actor can access;
- `knowledge.get_document`: inspect a document or chunk by id;
- `knowledge.list_sources`: list accessible enrolled sources;
- `knowledge.ingest_artifact`: request ingestion of an accessible Ravi artifact;
- `knowledge.explain_run`: inspect a retrieval run for debugging/evals.

Write/destructive tools MUST be separated from read tools and require stricter
capability checks.

## Search Tool Contract

`knowledge.search` MUST accept:

- query;
- organization;
- project or scope;
- optional source filters;
- optional strategy id;
- limit;
- caller task/session context when available.

It MUST return:

- retrieval run id;
- results with chunk ids;
- excerpts;
- citations;
- source labels;
- scores when safe;
- compact warnings for filtered/denied/stale results when useful.

It MUST NOT return raw vector ids, provider secrets, raw credential metadata, or
unauthorized source payloads.

## Local Agent Surface (`ravi knowledge`)

Local agents reach Console Knowledge through `ravi knowledge`, which calls the
organization routes in `../SPEC.md` ("Organization routes"):

| Command | Console route |
|---|---|
| `ravi knowledge search` | `POST /api/cli/knowledge/search` |
| `ravi knowledge read <kc:ref> --around N` | `POST /api/cli/knowledge/read` |
| `ravi knowledge why` | `GET /api/cli/knowledge/runs`, `runs/:id` |
| `ravi knowledge sources` | `GET /api/cli/knowledge/sources` |
| `ravi knowledge marks`, `propose`, digest, mirror | F2 routes (`knowledge/proposals`, `knowledge/marks`) |

- Refs are opaque (`kc:<chunk>`, `kr:<run>`) and every ref is re-checked live.
- The tool answers only the operator's own turns (terminal, own DM with an
  active binding, operator relay, own cron). Any other audience gets 403
  `KNOWLEDGE_TURN_NOT_OPERATOR`, which the OSS CLI maps to exit 3.
- Search output carries the reloaded text, trust tier, speakers, location, a
  link back (meeting at the call clock, page section) and `next` commands. The
  OSS side fences the text as quoted data.
- Runs and citations keep no chunk text, so `why` shows titles and links only
  for citations still visible to the caller.

## Agent Identity

Agent tools MUST execute as a resolved Ravi actor:

- user-delegated agent;
- project agent;
- organization service actor;
- local CLI installation linked to user/org/project.

The tool MUST NOT infer broad org access from the agent name alone.

## Prompting Guidance

Agents SHOULD use Knowledge tools when the user asks about prior meetings,
project memory, org documents, stored artifacts, or provider data.

Agents SHOULD cite Knowledge results when using them to answer.

Agents SHOULD ask for source enrollment or delegation when the expected data is
not accessible, instead of pretending the memory does not exist.

Agents MUST NOT call external RAG services directly when a Console Knowledge
tool exists for the same organization/project.

## Backend Access

Agent runtimes MUST NOT receive credentials for Vectorize, Qdrant, AI Search,
R2 raw vaults, or external RAG services as a way to search Console Knowledge.

If an agent needs Knowledge, it MUST call a Console-authorized tool that
resolves actor identity, scope, policy, retrieval run audit, and citations.

Tool output SHOULD be excerpt-first and citation-first. Full raw documents
SHOULD require a separate authorized read path.
