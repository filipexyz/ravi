"""Refuse to destroy from a Terraform state that holds anything not tagged for this round.

    python3 -I state-owner.py <terraform.tfstate> <run id>

Every managed resource whose type takes tags must carry ravi:run=<run id> (in tags_all). Resources without tags
(security-group rules, the EIP association) must sit in the same state as tagged ones of the round. Exit 0 when the
state belongs to the round; prints nothing.
"""
import json
import sys

UNTAGGED = {"aws_vpc_security_group_ingress_rule", "aws_vpc_security_group_egress_rule", "aws_eip_association"}


def main() -> int:
    state = json.load(open(sys.argv[1]))
    run_id = sys.argv[2]
    tagged = 0
    for resource in state.get("resources", []):
        if resource.get("mode") != "managed":
            continue
        for instance in resource.get("instances", []):
            attributes = instance.get("attributes", {})
            tags = attributes.get("tags_all") or attributes.get("tags")
            if tags is None:
                if resource.get("type") in UNTAGGED:
                    continue
                return 1
            if tags.get("ravi:run") != run_id:
                return 1
            tagged += 1
    has_resources = any(r.get("mode") == "managed" and r.get("instances") for r in state.get("resources", []))
    return 0 if tagged > 0 or not has_resources else 1


if __name__ == "__main__":
    sys.exit(main())
