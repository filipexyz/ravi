---
id: console/ravi-control/agents
title: "Ravi Control Agents And Capabilities"
kind: feature
domain: console
capability: ravi-control
feature: agents
tags:
  - ravi-control
  - agents
  - apps
  - capabilities
  - permissions
owners:
  - ravi-console
status: draft
normative: true
---

# Ravi Control Agents And Capabilities

## Intent

The Agents area explains which local agents exist, how they are configured,
what they can effectively do, and whether the installed Ravi version can
support a requested product action. It is not an unrestricted SDK explorer.

## Safe Capability Snapshot

Each installation MUST publish a signed, bounded capability snapshot derived
from its generated Ravi SDK registry, local permission metadata, Ravi App
manifests, and installed runtime version.

Each projected operation MUST include only safe metadata:

- stable Ravi action id and schema/profile version;
- product area and resource type;
- Ravi, SDK, registry, and Ravi App version/hash provenance;
- input/output schema references, not secret-bearing values;
- risk class: `read_only`, `mutating`, `destructive`, or `secret_bearing`;
- required local permission and product action;
- dry-run, idempotency, cancellation, streaming, and approval support;
- compatibility, availability, and health state.

The installation signs the snapshot with its enrolled identity. Console MUST
verify organization/installation binding, signature, monotonic version, age,
and compatibility before caching it.

## Discovery Is Authorization

The Console MUST filter the verified snapshot for the current actor before
rendering it. Local Ravi MUST repeat authorization on invocation. An operation
has one effective state:

- hidden;
- unavailable;
- visible read-only;
- allowed;
- approval required;
- denied;
- incompatible;
- degraded.

Hidden operation names, schemas, resources, counts, and health MUST NOT leak
through search, autocomplete, error text, activity, or API metadata.

## Agent Projection

For each permitted agent, the UI MAY show:

- stable local agent id and display name;
- profile, provider/model selection, health, and current work summary;
- composed Ravi Apps and version/provenance;
- effective skills, tools, commands, and operation groups;
- current local identity ceiling and narrower Console product role outcome;
- compatibility, drift, and upgrade guidance.

Prompts, raw agent instructions, credentials, provider configuration, private
paths, unrestricted schemas, and secret values MUST NOT appear in the safe
projection.

## Ravi Apps

Ravi Apps remain the portable capability modules that shape an agent harness.
One agent MAY compose multiple Apps. Console MAY project their safe identity,
version, operations, permissions, health, and provenance. It MUST NOT copy App
secrets or proprietary runtime behavior into the browser.

The existing managed harness compiler and tool projections MAY supply input to
the capability snapshot, but a compiled harness is not authorization by
itself.

## Mutations

Agent/App/profile/model changes MUST use `console/ravi-control/operations` and
`console/ravi-control/access`. Broad arbitrary invocation, raw `tools.invoke`,
shell, filesystem, credential administration, and blanket SDK access are not
allowed product shortcuts.

Mutations SHOULD roll out in risk order: read-only description, low-risk
idempotent settings with dry run, approval-gated configuration, then narrowly
designed secret-bearing flows last.
