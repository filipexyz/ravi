# AWS: one machine for the Ravi standalone proof

> Paths in this file are relative to `apps/console/` of the `filipexyz/ravi` repository.

Terraform for a single Ubuntu 24.04 machine where the standalone installer
(`deploy/standalone/`) is proven: Console, identity provider and Ravi on the
same host, reached by IP, with no DNS and no outside service.

## What it creates

6 resources, plus 3 security group rules (SSH, Console, IdP) for each distinct administrator
address, so 9 with one address:

- One EC2 `t3.large` (2 vCPU, 8 GiB) on Canonical's Ubuntu 24.04 LTS, with a
  60 GiB encrypted gp3 root volume. IMDSv2 only, no IAM role: nothing on the
  host can call AWS.
- One Elastic IP. The Console origin, the local CA and the IdP issuer are all
  tied to the address, so it has to survive a stop and start.
- One security group. SSH (22), the Console (443) and the IdP (8443) are open to
  the administrator only, and to nobody else: not even to the machine's own
  public address, because the installer makes the host answer for that address
  on its loopback, so Ravi reaches the Console without the packets leaving the
  machine, and the security group never sees them. Outbound is open (packages,
  container images, model providers). Nothing is open to the world, and the
  variables refuse it.
- One key pair, from `~/.ssh/ravi_standalone_ed25519.pub`.

It uses the default VPC. There is no load balancer, no DNS and no bucket.

The machine is plain on purpose. Docker and the Console stack are put there by
the standalone installer, and Ravi by its signed release (PROOF.md, step 3),
so the proof runs both on a clean box.

## Before the first apply

0. **A dedicated AWS account.** Run the proof in an AWS account used for nothing else. In a shared account the policy
   leaves subnets and existing network interfaces of other teams reachable (see "On an account that is shared" in
   [The IAM policy](#the-iam-policy)). If a dedicated account is not possible, add the condition that section proposes
   (`ec2:NetworkInterfaceID` null at launch) and fence the Elastic IP association to the module's VPC and subnet before
   the first apply, and record in `STATE.json` (created in step 0 of PROOF.md; `ec2.accountMode`: `dedicated` or `shared-with-conditions`) which one
   was used.
1. **AWS access.** Ask the owner of the account for an IAM user with
   programmatic access and the policy in `iam-policy.json` (see
   [The IAM policy](#the-iam-policy): only what Terraform calls, in one region,
   and it can change or remove only what carries this module's tag). Not the root
   user. Create it as a customer managed policy and attach it to the user: at 4.9 KB it is too long for an
   inline policy of a user (2,048 characters) and has about 1.2 KB left in a managed one (6,144), which the check guards. If you
   change the region, the instance type, the disk size or the image (`-var aws_region=...`, `instance_type`,
   `root_volume_gb`, `ami_id`), change them in the policy too: the section says where.
2. **Profile.**
   ```sh
   aws configure --profile ravi-standalone      # access key, secret, region
   aws sts get-caller-identity --profile ravi-standalone
   ```
3. **SSH key.** `ssh-keygen -t ed25519 -f ~/.ssh/ravi_standalone_ed25519`, or
   point `ssh_public_key_path` to another public key.

## Run

```sh
cd deploy/aws/standalone
terraform init
terraform plan        # reads the account, creates nothing
terraform apply
terraform output
```

Who can reach the machine: the public IP of the computer running Terraform is
detected and allowed, plus anything in `admin_cidrs`. If that IP changes, run
`terraform apply` again: it only edits security-group rules. To allow a
teammate or an office, set `admin_cidrs = ["203.0.113.7/32"]` in a
`terraform.tfvars` (see `terraform.tfvars.example`). Nothing wider than a /16 is
accepted, and no IPv6.

The first boot installs a few packages. Wait for it before the installer:

```sh
$(terraform output -raw ssh_command) 'cloud-init status --wait'
```

## Prove it

The installer is `deploy/standalone/install.sh` (see the README there). Five
checks make the proof: the Console and the IdP answer, the owner signs in and
changes the temporary password, Ravi links to the Console and lists the bases,
and the `main` agent answers a turn. [PROOF.md](PROOF.md) has every command, in
order, and how to record each check with its time and command.

The browser warns until it trusts the installer's local CA. That is expected.

## Prove it without anyone at the keyboard: `proof/aws-proof`

`proof/aws-proof` runs PROOF.md steps 1 to 6 by itself on a throwaway machine and destroys it, so a change to the
installer or to the standalone Console can be proven before it is reviewed. It runs on the computer that holds the
proof's AWS profile (named in `AWS_PROOF_PROFILE`), started from a clean checkout of `origin/dev`, one round at a time.

```sh
# From apps/console in a clean checkout of origin/dev, with terraform, aws, gh, ssh, scp, ssh-keygen, git, perl,
# python3 and shasum on the PATH.
export AWS_PROOF_PROFILE=<the proof's AWS profile>
deploy/aws/standalone/proof/aws-proof run \
  --console sha:<the full 40-character commit> --ravi release:<exact version, for example 3.261229.1> \
  [--pr filipexyz/ravi#<n>] [--max-minutes 60]
deploy/aws/standalone/proof/aws-proof status    # free, free with an unfinished round, or busy <round>
deploy/aws/standalone/proof/aws-proof sweep     # destroy, from their own state, rounds that did not finish
```

Both `--console` and `--ravi` are required: there is no default commit and no default release, and a channel name
(`next`) is refused, so a round never proves something other than what was asked. Without `--pr` the commit must
already be in `origin/dev`, as fetched by the round. With `--pr` it must be the head of that pull request when the
round starts, on a branch of this repository (forks are refused); a head that moves during the round makes it
`stale_head`. A Ravi built from a commit (`--ravi sha:`) is not in this version.

**What runs.** The command checks that it was started from a clean checkout of `origin/dev`, extracts `origin/dev`
with `git archive` into a directory of its own (under `~/ravi-standalone-proof/exec`), and runs from that copy: the
executor, the Terraform module, the on-machine steps and `flows.mjs`. A checkout that changes during the round does
not change it. The commit under test is only archived, with every filter configured on this computer and the signature
programs an export substitution could call turned off; none of its code runs here.

What a round does, in order:

1. **The release**, as PROOF.md and `docs/start/install` steps 2 and 4 do: the anchor against `main` and
   `gh attestation verify` of both tools; it also reads the commit in the release manifest. The approval of the release
   run is not checked here.
2. **The commit**, archived; a symbolic link in its installer bundle refuses the round.
3. **The machine**: a new state, a plan refused unless it is exactly the module's 9 creations, that plan applied, a
   second plan with no changes.
4. **On the machine**, over SSH with a key made for the round and none of this computer's SSH configuration: the hashes
   of what arrived are compared with what was sent, the image is built there, Ravi is installed with `--fresh`,
   `install.sh` runs (the line with the temporary password is dropped before its output is written anywhere), the
   commit it recorded is read as root and the image of the running Console container is compared with the one built;
   then the five answers of PROOF.md step 5 (exact redirect targets) and the issuer, the owner's first sign-in,
   `ravi login`, `ravi projects create` and `ravi bases list` with `flows.mjs`. The new password is drawn on the machine
   and never leaves it, nor does the temporary one.

Each machine step may print only `RESULT` lines, for the checks that step reports, once each, with a code from that
check's closed list (a word, or a measured value of a fixed shape: a commit, a version, a digest), at most 64 KiB; any
other line fails the step and is not written to the receipts or the result. A step whose SSH connection or script does
not end cleanly fails, whatever it printed before.

**Time.** One deadline for the round, counted from the start of the command: every command runs under it, in a process
group of its own that gets `SIGTERM` and then `SIGKILL` at the limit. Then the cleanup, with a fixed budget of 15
minutes, the destroy first.

**Cleanup.** The machine is destroyed from the round's own Terraform state, with the module the round applied with, on
every exit of the script; then the account is read twice, `AWS_PROOF_SETTLE_SECONDS` (20) apart, for anything left
with the round's tag (instance, address, security group, key pair). The state is destroyed only if every resource in
it is of the module's types, tagged for the round and linked inside it, and only in the account the round ran in, read
with the profile the round's Terraform uses. One kernel lock (flock), held by every command the round starts, keeps
`run` and `sweep` apart. A round this computer did not finish (a restart of the Ravi daemon, a reboot, a kill) blocks
the next `run` until `sweep` destroys it from its saved state; a round whose apply started and whose state was not
saved stays pending for the commands under "If a round is left behind".

| Exit | Meaning |
|---|---|
| 0 | every check passed, the machine is gone |
| 1 | a check failed, the round is incomplete, a step ended badly, the machine installed something other than what was asked, or the pull request moved; the machine is gone |
| 2 | the round did not start and nothing was created in AWS |
| 3 | a cleanup is not proven, of this round or of an earlier one that blocks it: run `aws-proof sweep`, then the commands under "If a round is left behind" |

Everything goes to `~/ravi-standalone-proof/runs/<round>/` (mode 0700). stdout has only `<check> <result> <code>`
lines and `result <round>`. The logs there are private: they hold the machine's address and the account.
`result.json` has only fields of a fixed list and codes of closed lists: what was asked (`requested`); what was tested
(`tested`: the Console commit and tree, the sha256 of the source archive and of the installer bundle, the commit the
installer recorded, the image built and the image running, the Ravi version asked and the one the machine reports, and
the commit in the release manifest); the executor commit; the pull request heads at start and end; `install_mode`;
`not_covered`; and the executor's exit. `summary.md` is the table to paste into the pull request; it opens with
"Coverage: fresh install only. An update from an earlier version was not tested." and the limit below. Neither file is
written if it would carry the machine's address, the account or anything shaped like a credential, and a result code
that does is replaced by `redacted` before anything is written.

From a Ravi thread, run it as a job with a deadline longer than the round: `RAVI_JOBS_DEADLINE_MS` at least
`(--max-minutes + 20) × 60000`.

Not covered by a round:

- **An update.** Only a fresh install: no earlier version, no `ravi update`, no state carried over.
- **A model turn (step 7), and the daemon after a reboot.** No model credential is read, asked for or sent: the round
  carries no secret.
- **The approval of the release run** and a hash per release file in the result: the release is checked by its anchor
  and attestation only.
- **Changes to the executor itself.** `aws-proof`, the Terraform module and `flows.mjs` run from `origin/dev`; a commit
  that changes them is marked `executor_changed`.

Limits that stay:

- **A commit acting against the proof.** From `install.sh` on, the machine runs the commit under test as root: it can
  print a passing line for a check it did not pass, and it can see the machine's address and the account and send
  them out. The checks after the install hold for a commit written in good faith, not against its author; the
  redaction stops an accidental leak, not one the commit makes on purpose. `summary.md` says so.
- **One AWS identity for every round and for the manual proof.** The proof's profile and its policy do not tell one
  round from another or from a machine made by hand; only the round's state and tag do, on this computer. A role per
  round, conditioned on its tag, is a follow-up.
- **The first destroy can be refused on `ec2:DisassociateAddress`.** In the manual proof of 30/12 the first destroy
  terminated the instance and removed the group, and only the address association was refused; a second destroy, with
  the instance gone, removed the association and the address. So when the first destroy exits 1, that refusal is its
  only error and the round's instance is already gone, the round runs the destroy once more and still requires an
  empty state and nothing left in the account. Any other error, a signal, a timeout or a live instance fails the
  cleanup; a second refusal fails it with a pointer to the commands below. The policy is not widened for it.
- **The first SSH contact trusts the host key it sees** (a `known_hosts` of the round's own, for an address the round
  has just created).
- **If this computer is lost,** nothing destroys the machine: see below.

### If a round is left behind

`aws-proof sweep` first. When the computer that ran it, or its round directory, is gone, list what carries a round tag
and remove it by hand with credentials that may. Each line shows the round and its `ravi:expires`: remove only
resources of one round, only once its `ravi:expires` is in the past, and only what is linked to that round's machine
or to nothing.

```sh
P="--profile $AWS_PROOF_PROFILE --region us-east-2"
R='Tags[?Key==`ravi:run`]|[0].Value, Tags[?Key==`ravi:expires`]|[0].Value'
aws ec2 describe-instances $P --filters Name=tag-key,Values=ravi:run Name=instance-state-name,Values=pending,running,stopping,stopped \
  --query "Reservations[].Instances[].[InstanceId, $R]" --output text
aws ec2 describe-addresses $P --filters Name=tag-key,Values=ravi:run --query "Addresses[].[AllocationId, AssociationId, InstanceId, $R]" --output text
aws ec2 describe-security-groups $P --filters Name=tag-key,Values=ravi:run --query "SecurityGroups[].[GroupId, $R]" --output text
aws ec2 describe-key-pairs $P --filters Name=tag-key,Values=ravi:run --query "KeyPairs[].[KeyName, $R]" --output text
# then, for each id listed: terminate-instances, disassociate-address and release-address,
# delete-security-group (after the instance is gone) and delete-key-pair.
```

A forgotten machine costs about US$ 0.10 an hour (a `t3.large`, 60 GiB of gp3 and one public IPv4 address, at
us-east-2 on-demand prices as published, not checked against the account's bill): about US$ 2.30 a day, about
US$ 70 a month, until `sweep`, the next `run` or the commands above remove it. A round itself is at most
`--max-minutes` plus 15 minutes of cleanup.

## The IAM policy

`iam-policy.json` is what the user that runs Terraform needs, and not more. It is built from what the AWS provider
really calls, not from memory:

- **Only the EC2 actions the module calls.** [`test/ec2-calls.txt`](test/ec2-calls.txt) is the list, and
  `test/moto-apply.sh` compares it with the provider's own debug log on every run (create, plan, a change of
  administrators, destroy): a module or provider change that needs another action fails until the list says so
  (`UPDATE_EC2_CALLS=1` rewrites it). The policy allows those actions, plus `ec2:CreateTags` (EC2 asks for it to tag a
  resource while it creates it), with no wildcard, no other service and one region.
- **Reading is open in the region, except what shows the content of a machine. Creating is narrow. Changing or removing is
  fenced by a tag.**
  - A leaked key can read what EC2 says about the region. It cannot read what a machine that is not the module's
    holds: `DescribeInstanceAttribute` (user data) is allowed only on instances that carry the tag, and
    `GetInstanceUefiData` is not allowed at all. The provider asks `GetInstanceUefiData` only when it looks the image up
    (`ami_id = null`), about the image (the `aws_ami` data source passes the image id as the instance id), and ignores any
    error (terraform-provider-aws v6.74.0, `ec2_ami_data_source.go:350-356`); nothing in the module reads the answer. So that
    call is refused on purpose: expect it in CloudTrail on each plan or apply with `ami_id = null`, and no failure. The check
    refuses a policy that allows it.
  - It can launch an instance only of the module's type (`t3.large`) and only when the request carries
    `Project = ravi-standalone`; the disk of that launch only `gp3`, at most 60 GiB (the module's `root_volume_gb`),
    with no more IOPS and throughput than gp3 gives for free (3000 and 125; the cap is `...IfExists`, because the module
    sets neither and a plain cap on a key the request does not carry is false), encrypted, and tagged; the image only the one the module pins by its id (`ami_id`, Canonical's Ubuntu 24.04 amd64
    in `us-east-2`; not by owner: that image carries the owner alias `amazon`, and `ec2:Owner = 099720109477` refused the
    launch in a real account, while `amazon` would also let in the paid images of AWS); and only into the security group of the module, which carries the tag. It can make an address, a security group
    and a key pair only when the request carries the tag too. It cannot launch another type of machine, an `io2` disk, a
    disk over 60 GiB, provisioned IOPS or throughput, an unencrypted copy or a paid image, and what it makes is what the
    fence below covers. It can still launch more machines of the module's type, each with more than one 60 GiB disk (the
    cap is per disk, and no condition key counts the disks of a launch): a budget alert is the only brake on how much.
  - `TerminateInstances`, `DeleteSecurityGroup`, `DeleteKeyPair`, `ReleaseAddress`, the revoking and authorizing of
    security-group rules and the association of the Elastic IP are allowed only on resources that carry
    `Project = ravi-standalone`. The module puts that tag on everything it creates (the provider tags the instance and its
    disk at launch, and the rest when it makes them), the apply test checks that the machine, its disk, the security group,
    the Elastic IP and the key pair have it, and `tags` refuses a `Project` of its own. So a leaked key cannot terminate
    the instances or edit the security groups of the rest of the account.
- **`ec2:CreateTags` works only while something is being created** (`ec2:CreateAction`: the calls that create, which
  include `AuthorizeSecurityGroupIngress` and `Egress` for the rules of a group), or the key could tag somebody else's
  resource into the fence. For a rule, the value EC2 sends is the name of the call that makes it, as for the other
  resources, and that has not run against IAM: if an apply is refused on `ec2:CreateTags` for a `security-group-rule`,
  read the decoded message for the value that EC2 sent.
- **What cannot carry a tag has statements of its own, one action at a time**: taking the module's Elastic IP off a network
  interface (the address is fenced, so only the module's address can leave an interface; EC2 creates the interface of the
  machine and nothing in the module tags it). Associating is not one of them: the module associates by instance, so
  `AssociateAddress` is allowed only on the tagged address and the tagged instance, and the module's address cannot be put
  on a network interface of somebody else. Also: the
  authorizing of a rule on the rule itself (it has no tag yet), `CreateSecurityGroup` on the VPC it is made in (the default
  VPC of the account is not the module's), and what a launch is given that is not the module's (the key pair, the subnet and
  the network interface). Any other write on those resources has to be fenced like the rest: the check refuses it.
- **On an account that is shared, what is left**: a launch can still use any subnet and any existing network interface of the
  region (neither carries a tag of the module), so a machine of the key can sit in the network of somebody else. An existing
  interface also brings the security groups it already has, and the request then names no group, so the fence on the group
  of a launch does not reach it (inference about EC2, not run against IAM): an interface of another team that is
  `available`, in the group that reaches a production database, would put a machine of the key in that group. If the
  account is shared, the fix to try at the first apply is to allow `network-interface/*` in the launch only when
  `ec2:NetworkInterfaceID` is null, that is, for the interface that the launch makes itself (not proven: it depends on EC2
  leaving the key out for a new interface). An account dedicated to the proof makes this moot. `AssociateAddress` has no
  grant on `network-interface`: the AWS reference lists that resource for the call, and the module names an instance, so
  IAM should not evaluate an interface there (not yet run against IAM: if the first apply is refused on
  `ec2:AssociateAddress` for a `network-interface`, read the decoded message before widening anything).
- **The policy names the module's region, instance type, disk and image** (`us-east-2`, `t3.large`, `gp3`, 60 GiB,
  `ami-0be55ff1a61ce4469`). If you change `aws_region`, `instance_type`, `root_volume_gb` or `ami_id` (an image id is per
  region: another region needs its own), change them in the policy too (every `us-east-2`, `ec2:InstanceType`,
  `ec2:VolumeSize`, the image ARN); the check refuses a policy that does not carry the module's defaults, and an apply with a
  policy that differs fails closed. With `ami_id = null` the module looks the newest Canonical image up, and the policy
  refuses the launch until its id is pinned there.
- **`ModifyNetworkInterfaceAttribute` is not allowed**, though the mock apply calls it: only moto does, because it does
  not report an instance's security groups. On AWS the plan after an apply is empty. Replacing the security group
  (changing its description, for example) would probably need it, on that interface: add it then, on purpose, and the
  check will ask for a fence or for an entry in its list of excused pairs (`EDGES`) with the reason, so it is a decision in
  a review and not a line in a statement.

`test/iam-policy-check.sh` checks all of this against the list on every run, and its `self-test` proves that it refuses
a policy with a wildcard, with one action too many or too few, without a region, with a resource whose type has a wildcard,
with a create on a type of resource that the module's calls do not evaluate (a launch template, a pool of addresses),
with a write that no tag fences (whatever its name starts with: the check allows reads and the four creates by name, fences
everything else, and excuses a resource without a fence only for the action that needs it), with a create that does not
ask for the Project tag, that launches another instance type, another disk or another image than the pinned one, or that joins any
security group, with what shows a machine read without the fence, with `CreateTags` outside the creating calls, or with a
statement dropped that a call needs (the disk of a launch, the VPC of a group: IAM would refuse the call at the first apply,
and the mock does not evaluate IAM). It checks the policy's structure. **It does not prove that a real account accepts
it**: only IAM can, and there is no account yet. The tag conditions are written from the AWS reference of EC2 (which
resource types each action lists, and which of them take `aws:ResourceTag` or `aws:RequestTag`), and they have not run
against IAM.

If the first `terraform apply` answers `UnauthorizedOperation`, it names the action. The `ravi-standalone` user cannot
decode the message (`sts:DecodeAuthorizationMessage` is not in its policy): the account owner decodes it with their own
credentials (`aws sts decode-authorization-message --encoded-message <the long string>`). Then allow that one action in
the narrowest statement, in `iam-policy.json` and in `test/ec2-calls.txt`, have the change reviewed, and apply again.
Never replace the policy with a broader managed one, even for a short time. An account whose
default EBS key is a customer key also needs KMS permissions on that key for the encrypted root volume, which this policy
does not give (the AWS managed `aws/ebs` key needs none).

## Cost and cleanup

The machine bills while it exists: instance, disk and the public IPv4 address.
The `ravi-standalone` policy can stop and start the instance of the module, and no other (`ec2:StopInstances` and
`ec2:StartInstances`, fenced by the Project tag; Terraform never calls them):
`aws ec2 stop-instances --profile ravi-standalone --instance-ids "$(terraform output -raw instance_id)"`. The disk and the
address stay, and the address keeps billing while the machine is stopped. `terraform destroy` removes everything, **including the data on the
disk**. There is no backup.

## State

Terraform keeps its state in `terraform.tfstate` here, ignored by git. Whoever
applied owns it: back it up before changing computers, and destroy before
deleting it. A proof does not justify a remote backend.

## Things that bite

- **A newer Ubuntu image never replaces the machine.** The image is chosen at
  creation, and `ami` and `user_data` are ignored afterwards. To start over:
  `terraform apply -replace=aws_instance.this` (this loses the disk).
- **The SSH key is launch-only.** EC2 writes it into the machine's `authorized_keys`
  once, at first boot. Changing `ssh_public_key_path` or `ssh_public_key` later
  changes nothing on the running machine, and Terraform leaves the key pair alone
  too: with any valid key, `terraform plan` shows no resource change (when
  `ssh_public_key` is not set, only the `ssh_command` output changes; a key path
  that does not exist or holds no key makes the plan fail), so a plan without
  resource changes says nothing about a rotation. To rotate a key: log in with the old one, add the new
  public key to `~/.ssh/authorized_keys`, check that the new key logs in, **remove
  the line of the old key and check that the old key no longer logs in**, and only
  then change the variable and run `terraform apply -replace=aws_key_pair.this`, so
  that the record in AWS, and a machine launched later, carry the new key (the
  running machine is not touched). After a leak, removing the line is what stops the
  old key: nothing in Terraform does it. `terraform output ssh_command` follows
  `ssh_public_key_path`; with `ssh_public_key` (the key as text) it names no private
  key, because Terraform cannot know it. Starting over with another key means
  replacing the machine (the first bullet), which loses the disk.
- **No default VPC** in the account: pass `-var subnet_id=subnet-...`. That
  subnet needs a route to an internet gateway.
- **A detected IP that is a VPN or a shared office address** opens the machine to
  that whole network. Use `detect_operator_ip = false` and list the exact
  addresses in `admin_cidrs`.

## Test

`test/moto-apply.sh` applies the module to [moto](https://github.com/getmoto/moto),
an in-memory AWS mock, and checks what was built: the firewall refusals, the
image filter against decoys, the security posture, that later changes never
replace the machine, that what Terraform may change or remove carries the tag the IAM policy fences by, that a forced
rotation of the key (`-replace=aws_key_pair.this`) changes the key in AWS and leaves the machine alone, that destroy
leaves nothing behind, and which EC2 actions the provider called (the IAM policy has to match them:
`test/iam-policy-check.sh`). `test/mutants.sh` breaks one guarantee at a time to prove that the test fails when it
should. The mock runs in loopback with fake credentials and touches no AWS account; with `detect_operator_ip = true` it
still makes one HTTPS call to `https://checkip.amazonaws.com`.

What CI runs, by what changed (pull requests and pushes to `dev`; none of these workflows is part of the Quality Gate):

| Change | Workflows |
|---|---|
| the module, this README, the lock file or `test/**` | Console standalone Terraform and Terraform mutants |
| `PROOF.md` alone | none |
| `proof/**` or `deploy/standalone/e2e/flows.mjs` | Console standalone proof tools (also the `aws-proof` tests and mutants) |
| `deploy/standalone/install.sh` or `deploy/standalone/e2e/bare-ubuntu-pm2.sh` | Console standalone bare Ubuntu |
| one of the four workflow files | that workflow |

```sh
python3 -m venv ~/.cache/moto && ~/.cache/moto/bin/pip install 'moto[server]==5.2.6'
MOTO_SERVER=~/.cache/moto/bin/moto_server deploy/aws/standalone/test/moto-apply.sh
```

It does not prove that a real account accepts the module. A `terraform plan` with
the real profile proves the reads and shows the planned changes; it does not prove
the writes: the first `terraform apply` of PROOF.md exercises the creation and the
tags, and `terraform destroy` in its step 9 the removal.
