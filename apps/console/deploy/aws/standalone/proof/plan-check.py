"""Check a saved Terraform plan before it is applied: exactly N creations and nothing else.

    python3 -I plan-check.py <plan.json from `terraform show -json`> <N>

Data sources are reads and do not count. Exit 0 when the plan only creates the N managed resources; prints nothing.
"""
import json
import sys


def main() -> int:
    plan = json.load(open(sys.argv[1]))
    expected = int(sys.argv[2])
    creates = 0
    for change in plan.get("resource_changes", []):
        if change.get("mode") == "data":
            continue
        actions = change.get("change", {}).get("actions", [])
        if actions == ["create"]:
            creates += 1
        elif actions != ["no-op"]:
            return 1
    return 0 if creates == expected else 1


if __name__ == "__main__":
    sys.exit(main())
