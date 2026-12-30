"""Refuse to destroy from a Terraform state that holds anything that is not this round's, or links to something else.

    python3 -I state-owner.py <terraform.tfstate> <run id>

Only the module's resource types are accepted. Every tagged resource (instance, address, security group, key pair)
must carry ravi:run=<run id>. The ones without tags must point inside the same state: a security-group rule at a group
of the state, the address association at an instance and an address of the state. A state with only untagged
resources is refused. Exit 0 when the state belongs to the round; prints nothing.
"""
import json
import sys

TAGGED = {"aws_instance", "aws_eip", "aws_security_group", "aws_key_pair"}
RULES = {"aws_vpc_security_group_ingress_rule", "aws_vpc_security_group_egress_rule"}
ASSOCIATION = "aws_eip_association"


def main() -> int:
    state = json.load(open(sys.argv[1]))
    run_id = sys.argv[2]
    found = []
    for resource in state.get("resources", []):
        if resource.get("mode") != "managed":
            continue
        kind = resource.get("type")
        if kind not in TAGGED | RULES | {ASSOCIATION}:  # guard:known-types
            return 1
        for instance in resource.get("instances", []):
            found.append((kind, instance.get("attributes") or {}))
    if not found:
        return 0

    ids = {kind: set() for kind in TAGGED}
    tagged = 0
    for kind, attributes in found:
        if kind not in TAGGED:
            continue
        tags = attributes.get("tags_all") or attributes.get("tags") or {}
        if tags.get("ravi:run") != run_id:
            return 1
        tagged += 1
        # Only real identifiers: a missing one must never match a missing reference.
        for key in ("id", "allocation_id") if kind == "aws_eip" else ("id",):
            value = attributes.get(key)
            if isinstance(value, str) and value:  # guard:ids-non-empty
                ids[kind].add(value)
    if tagged == 0:
        return 1
    for kind, attributes in found:
        # An untagged resource that does carry a round tag must carry this round's.
        tags = attributes.get("tags_all") or attributes.get("tags") or {}
        if kind not in TAGGED and "ravi:run" in tags and tags["ravi:run"] != run_id:  # guard:untagged-own-tag
            return 1
        if kind in RULES and attributes.get("security_group_id") not in ids["aws_security_group"]:  # guard:rule-link
            return 1
        if kind == ASSOCIATION and (  # guard:association-link
            attributes.get("instance_id") not in ids["aws_instance"]
            or attributes.get("allocation_id") not in ids["aws_eip"]
        ):
            return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
