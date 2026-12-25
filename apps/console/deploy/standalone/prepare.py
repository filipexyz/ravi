#!/usr/bin/env python3
"""Generate ONE standalone Ravi Console installation: single tenant, reached by IP.

What it writes under a NEW root (it never regenerates an existing one, so a
secret is created exactly once):

  installation.json          manifest: address, origins, images, source revision
  compose.json               Console + Postgres + Keycloak + scheduler + Caddy
  config/Caddyfile           Console on https://<address>/, IdP on https://<address>:8443/
  config/jobs.json           HTTP jobs of the open modules (read from modules/*/module.json)
  config/scheduler.mjs       the scheduler the `scheduler` service runs
  config/postgres-init.sh    roles and databases of a first, empty cluster
  secrets/*.env              one env file per service
  secrets/realm.json         Keycloak realm with the owner, whose password is temporary
  secrets/bootstrap.json     the organization and owner the Console is bootstrapped with
  secrets/tls/               a private CA and a server certificate with the address in its SAN
  secrets/owner-password     the temporary owner password, printed once by the installer

Python standard library only. OpenSSL must be on the PATH.
"""
from __future__ import annotations

import argparse
import base64
import ipaddress
import json
import os
import re
import secrets
import shutil
import string
import subprocess
import sys
import uuid
from pathlib import Path

HERE = Path(__file__).resolve().parent
PROJECT = "ravi-standalone"
REALM = "ravi"
IDP_PORT = 8443
CLIENT_ID = "console"

# Third-party images are pinned by digest. The Console image is the one this
# repository builds (Dockerfile.selfhost); the installer receives it by name.
IMAGES = {
    "postgres": "postgres:17.11-bookworm@sha256:858bb5e98eed02eb8cafbcdc007f9a65d1b613972028944a8ec2133ccaf80d27",
    "keycloak": "quay.io/keycloak/keycloak:26.8.1@sha256:79c623a22abacf3fe6c00a5fb30f5b7843d717b234033b80995891c06116d244",
    "proxy": "caddy:2.11.7-alpine@sha256:eb4d35b7452d1ab6171fbdbe8d9275b2301dad6dad92115d91e19fb9b24d510f",
}

# UIDs the images run as; the data directories are chowned to them when root.
UIDS = {"postgres": 999, "keycloak": 1000, "console": 10000, "proxy": 10002, "scheduler": 10000}

PASSWORD_ALPHABET = string.ascii_letters + string.digits

# PKCS#8 header of an Ed25519 private key (RFC 8410): the DER is this prefix and the 32-byte seed.
ED25519_PKCS8_PREFIX = bytes.fromhex("302e020100300506032b657004220420")


def authority_signing_key() -> str:
    """The Ed25519 key the Console signs authority documents with (spec console/authority), as base64 PKCS#8 DER.

    Built from 32 random bytes and the fixed header, so no tool is needed. It is a secret of this installation and must
    be in its backup: losing it leaves every daemon without authority until they fetch the new public key.
    """
    return base64.b64encode(ED25519_PKCS8_PREFIX + secrets.token_bytes(32)).decode()


class PrepareError(ValueError):
    """The request cannot produce a safe installation."""


def origins(address: str) -> dict[str, str]:
    """The two HTTPS origins. The address is an IPv4 literal: the plan has no DNS."""
    try:
        parsed = ipaddress.ip_address(address)
    except ValueError as error:
        raise PrepareError(f"The address must be an IP literal, got {address!r}") from error
    if parsed.version != 4:
        raise PrepareError("Only IPv4 addresses are supported")
    if parsed.is_unspecified or parsed.is_multicast:
        raise PrepareError("The address must be one a browser can reach")
    console = f"https://{address}"
    idp = f"https://{address}:{IDP_PORT}"
    return {"console": console, "idp": idp, "issuer": f"{idp}/realms/{REALM}"}


def oss_jobs(source_root: Path) -> list[dict[str, str]]:
    """The HTTP jobs of the modules the open distribution ships.

    The list comes from the manifests, never from a copy kept by hand: a module
    that adds or drops a job changes what the scheduler calls on the next install.
    A job with a `worker` instead of a `path` belongs to a Cloudflare Worker and
    does not exist here.
    """
    jobs: list[dict[str, str]] = []
    manifests = sorted((source_root / "modules").glob("*/module.json"))
    if not manifests:
        raise PrepareError(f"No module manifests under {source_root / 'modules'}")
    for manifest in manifests:
        data = json.loads(manifest.read_text())
        if data.get("distribution") != "oss":
            continue
        module_id = data.get("id") or manifest.parent.name
        for job in data.get("jobs") or []:
            path = job.get("path")
            schedule = job.get("schedule")
            if not path or not schedule:
                continue
            if not path.startswith("/"):
                raise PrepareError(f"Job {module_id}.{job.get('id')} has a path that is not absolute")
            jobs.append({"id": f"{module_id}.{job['id']}", "path": path, "schedule": schedule})
    if not jobs:
        raise PrepareError("The open distribution declares no HTTP jobs; refusing to install a scheduler with nothing to call")
    return jobs


# The IdP port serves what a browser needs to sign in to the realm of the installation, and nothing else. It is an allowlist,
# as the Keycloak guide for a reverse proxy says, and not a list of what to refuse: a list of refusals has to name every form a
# path can take, and the allowlist only the paths that are needed. Here a path that is not on the list answers 404, and so does
# any path with a `;`, which no sign-in needs (it starts a path parameter in some servers, so the proxy and the server behind it
# can read different segments; Keycloak 26.8.1 refuses it by itself with a 400 `invalidCharacter`, which the end-to-end run
# measures, and the proxy does not lean on that). The admin console and the master realm are not on the list. To use them on
# purpose, add `/admin /admin/* /realms/master /realms/master/*` to the `@idp` line of config/Caddyfile and restart the proxy,
# then take them out and restart it again.
IDP_PATHS = f"/realms/{REALM} /realms/{REALM}/* /resources/* /js/* /robots.txt"

# The list above is compared with a copy of the path that Caddy has decoded and cleaned, and the original is what Keycloak
# gets. The two can read it differently: Vert.x, which Keycloak routes on, decodes only unreserved characters, so a `%2F` stays
# inside one segment, and then it resolves the `..`. `/realms/ravi/a%2Fb/../../master/.well-known/openid-configuration` is under
# `/realms/ravi/*` for Caddy, and that routing would read it as the `master` realm (`/realms/ravi/a%2Fb%2Fc/../../../admin/
# master/console/` as its admin console). Keycloak 26.8.1 refuses a raw path with a `..` by itself (400 `missingNormalization`,
# which the end-to-end run prints), but the proxy does not lean on a check on the other side: the path is also read as the
# client wrote it, before the query. An encoded `/`, `\`, `.` or `%`, a `\`, and a `.` or `..` segment answer 404: no sign-in
# writes a path that way, and a `%2F` after the `?` (a `redirect_uri`) is not looked at.
RAW_UNSAFE = r"^[^?]*(?i:%2f|%5c|%2e|%25|\\|/\.\.?(?:/|$|\?))"


def caddyfile(address: str) -> str:
    """Console on 443 and the IdP on 8443, both with one certificate.

    Browsers send no SNI for an IP address, so `default_sni` makes the choice explicit.
    """
    tls = " tls /run/tls/server.crt /run/tls/server.key\n"
    forwarded = "   header_up X-Forwarded-Proto https\n"
    return (
        "{\n admin off\n auto_https off\n default_sni " + address + "\n}\n"
        f"https://{address} {{\n{tls} reverse_proxy console:3000 {{\n{forwarded} }}\n}}\n"
        f"https://{address}:{IDP_PORT} {{\n{tls}"
        f" @raw_unsafe vars_regexp {{http.request.orig_uri}} `{RAW_UNSAFE}`\n"
        " handle @raw_unsafe {\n  respond 404\n }\n"
        ' @semicolon path_regexp ";"\n'
        " handle @semicolon {\n  respond 404\n }\n"
        f" @idp path {IDP_PATHS}\n"
        f" handle @idp {{\n  reverse_proxy keycloak:8080 {{\n{forwarded}   header_up X-Forwarded-Port {IDP_PORT}\n  }}\n }}\n"
        " handle {\n  respond 404\n }\n}\n"
    )


def realm(address: str, owner: dict, client_secret: str, password: str) -> dict:
    """The Keycloak realm. The owner's password is temporary: the first login must replace it."""
    origin = origins(address)["console"]
    return {
        "realm": REALM,
        "enabled": True,
        "sslRequired": "all",
        "registrationAllowed": False,
        "resetPasswordAllowed": False,
        "loginWithEmailAllowed": True,
        "duplicateEmailsAllowed": False,
        "bruteForceProtected": True,
        "clients": [{
            "clientId": CLIENT_ID,
            "enabled": True,
            "protocol": "openid-connect",
            "publicClient": False,
            "secret": client_secret,
            "standardFlowEnabled": True,
            "directAccessGrantsEnabled": False,
            "serviceAccountsEnabled": False,
            "redirectUris": [origin + "/callback"],
            "webOrigins": [origin],
            "attributes": {"pkce.code.challenge.method": "S256", "post.logout.redirect.uris": origin + "/*"},
            "defaultClientScopes": ["web-origins", "acr", "profile", "email"],
        }],
        "users": [{
            "id": owner["subject"],
            "username": owner["email"],
            "email": owner["email"],
            "emailVerified": True,
            "enabled": True,
            "firstName": owner["first"],
            "lastName": owner["last"],
            "requiredActions": ["UPDATE_PASSWORD"],
            "credentials": [{"type": "password", "value": password, "temporary": True}],
        }],
    }


def compose(root: Path, address: str, console_image: str) -> dict:
    """The Docker Compose project, as JSON (a subset of YAML, which `docker compose -f` reads)."""

    def mount(source: str, target: str, ro: bool = False) -> dict:
        return {"type": "bind", "source": str(root / source), "target": target, "read_only": ro, "bind": {"create_host_path": False}}

    def service(name: str, image: str, **extra) -> dict:
        base = {
            "image": image,
            "user": f"{UIDS[name]}:{UIDS[name]}",
            "restart": "unless-stopped",
            "security_opt": ["no-new-privileges:true"],
            "cap_drop": ["ALL"],
            "read_only": True,
            "networks": ["backend"],
            "tmpfs": ["/tmp"],
            "logging": {"driver": "json-file", "options": {"max-size": "10m", "max-file": "3"}},
            "pids_limit": 256,
            "mem_limit": "1g",
        }
        base.update(extra)
        return base

    def health(test: list[str], start: str = "60s", retries: int = 8) -> dict:
        return {"test": test, "interval": "15s", "timeout": "5s", "start_period": start, "retries": retries}

    ca = mount("secrets/tls/ca.crt", "/run/tls/ca.crt", True)
    services = {
        "postgres": service(
            "postgres", IMAGES["postgres"],
            env_file=[str(root / "secrets/postgres.env")],
            volumes=[mount("data/postgres", "/var/lib/postgresql/data"), mount("config/postgres-init.sh", "/docker-entrypoint-initdb.d/10-services.sh", True)],
            tmpfs=["/tmp", "/var/run/postgresql:uid=999,gid=999,mode=0770"],
            healthcheck=health(["CMD-SHELL", "pg_isready -U postgres -d postgres"]),
        ),
        "keycloak": service(
            "keycloak", IMAGES["keycloak"],
            # The stock startup does Quarkus augmentation, so the layer stays writable.
            read_only=False,
            command=["start", "--import-realm"],
            env_file=[str(root / "secrets/keycloak.env")],
            environment={
                "KC_DB": "postgres",
                "KC_DB_URL": "jdbc:postgresql://postgres:5432/keycloak",
                "KC_DB_USERNAME": "keycloak",
                # The full URL, port included: it is what the browser and the Console both use.
                "KC_HOSTNAME": origins(address)["idp"],
                "KC_HOSTNAME_STRICT": "true",
                "KC_HTTP_ENABLED": "true",
                "KC_PROXY_HEADERS": "xforwarded",
                "KC_HEALTH_ENABLED": "true",
                "JAVA_OPTS_KC_HEAP": "-Xms128m -Xmx768m",
            },
            volumes=[mount("data/keycloak", "/opt/keycloak/data"), mount("secrets/realm.json", "/opt/keycloak/data/import/ravi.json", True)],
            depends_on={"postgres": {"condition": "service_healthy"}},
            mem_limit="1536m",
            cpus=2,
            healthcheck={
                "test": ["CMD", "bash", "-ec", "exec 3<>/dev/tcp/127.0.0.1/9000; printf 'GET /health/ready HTTP/1.0\\r\\n\\r\\n' >&3; IFS= read -r response_line <&3; [[ $$response_line == *' 200 '* ]]"],
                "interval": "15s", "timeout": "5s", "start_period": "120s", "retries": 16,
            },
        ),
        "console": service(
            "console", console_image,
            # `egress` is how the Console reaches the IdP at the public address: the address is
            # local to the host (see install.sh), so the request leaves through the bridge gateway.
            networks=["backend", "egress"],
            env_file=[str(root / "secrets/console.env")],
            volumes=[ca],
            tmpfs=["/tmp", "/app/.next/cache:uid=10000,gid=10000,mode=0700"],
            mem_limit="2g",
            depends_on={"postgres": {"condition": "service_healthy"}, "keycloak": {"condition": "service_healthy"}},
            healthcheck=health(["CMD", "node", "-e", "fetch('http://127.0.0.1:3000/login',{redirect:'manual'}).then(r=>process.exit(r.status<400?0:1)).catch(()=>process.exit(1))"]),
        ),
        "scheduler": service(
            "scheduler", console_image,
            command=["node", "/opt/standalone/scheduler.mjs"],
            env_file=[str(root / "secrets/scheduler.env")],
            volumes=[mount("config/scheduler.mjs", "/opt/standalone/scheduler.mjs", True), mount("config/jobs.json", "/opt/standalone/jobs.json", True)],
            mem_limit="128m",
            depends_on={"console": {"condition": "service_healthy"}},
        ),
        "proxy": service(
            "proxy", IMAGES["proxy"],
            cap_add=["NET_BIND_SERVICE"],
            ports=[{"target": 443, "published": "443", "protocol": "tcp", "mode": "host"}, {"target": IDP_PORT, "published": str(IDP_PORT), "protocol": "tcp", "mode": "host"}],
            networks=["backend", "front"],
            volumes=[mount("config/Caddyfile", "/etc/caddy/Caddyfile", True), mount("secrets/tls/server.crt", "/run/tls/server.crt", True), mount("secrets/tls/server.key", "/run/tls/server.key", True)],
            tmpfs=["/tmp", "/data:uid=10002,gid=10002", "/config:uid=10002,gid=10002"],
            mem_limit="192m",
            depends_on={"console": {"condition": "service_healthy"}},
        ),
    }
    return {
        "name": PROJECT,
        "services": services,
        "networks": {"backend": {"internal": True}, "front": {}, "egress": {}},
    }


# A DNS name no one can own (RFC 6761): the only DNS name the CA may sign for, so that it may sign for none that exist.
NO_DNS_NAME = "ravi-standalone.invalid"


def tls(root: Path, address: str, run=None) -> None:
    """A private CA and one server certificate whose only name is the address.

    The CA is trusted by this machine and, when the operator follows the README, by a browser on another one, and its key
    lives on this machine. It is constrained (a critical name constraint) to no DNS name that exists, so a stolen key
    cannot sign a certificate for any site with a name that a client trusting the CA would accept.

    It is deliberately NOT constrained to the address. Bun, which runs the Ravi CLI, rejects every chain that has an IP
    name constraint (`UNSUPPORTED_CONSTRAINT_TYPE`, checked with Bun 1.3 and 1.4; Node, curl and browsers accept it), and the
    CLI has to trust this CA. What stays open is a certificate for an IP address, which only matters for an HTTPS service
    that is reached by a literal IP. A test keeps the IP constraint out, and the end-to-end `ravi login` is the real check.

    The server certificate has no CN: OpenSSL checks a CN that looks like a host name against the DNS constraint.
    """
    run = run or (lambda args: subprocess.run(args, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL))
    directory = root / "secrets/tls"
    san = f"subjectAltName=IP:{address}"
    constraints = f"nameConstraints=critical,permitted;DNS:{NO_DNS_NAME}"
    (directory / "openssl.cnf").write_text(f"[leaf]\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\n{san}\n")
    run(["openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes",
         "-keyout", str(directory / "ca.key"), "-out", str(directory / "ca.crt"), "-days", "3650", "-sha256",
         "-subj", "/CN=Ravi Standalone CA", "-addext", "basicConstraints=critical,CA:TRUE", "-addext", "keyUsage=critical,keyCertSign,cRLSign",
         "-addext", constraints])
    run(["openssl", "req", "-new", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes",
         "-keyout", str(directory / "server.key"), "-out", str(directory / "server.csr"), "-subj", "/O=Ravi Standalone"])
    run(["openssl", "x509", "-req", "-in", str(directory / "server.csr"), "-CA", str(directory / "ca.crt"), "-CAkey", str(directory / "ca.key"),
         "-CAcreateserial", "-out", str(directory / "server.crt"), "-days", "397", "-sha256", "-extfile", str(directory / "openssl.cnf"), "-extensions", "leaf"])
    (directory / "ca.crt").chmod(0o444)
    (directory / "server.crt").chmod(0o444)
    (directory / "ca.key").chmod(0o400)
    (directory / "server.key").chmod(0o400)
    if os.geteuid() == 0:
        os.chown(directory / "server.key", UIDS["proxy"], UIDS["proxy"])


def source_revision(source_root: Path) -> str:
    """The commit of the source the image was built from; `unknown` for an archive without .git."""
    marker = source_root / "SOURCE_REVISION"
    if marker.is_file():
        value = marker.read_text().strip()
        if re.fullmatch(r"[0-9a-f]{40}", value):
            return value
    try:
        return subprocess.check_output(["git", "-C", str(source_root), "rev-parse", "HEAD"], text=True, stderr=subprocess.DEVNULL).strip()
    except (subprocess.CalledProcessError, FileNotFoundError):
        return "unknown"


def prepare(root: Path, address: str, source_root: Path, console_image: str, owner_email: str, org_name: str, tls_run=None) -> dict:
    if not root.is_absolute() or root.exists() or root.is_symlink():
        raise PrepareError("A new absolute directory is required; an existing installation is never regenerated")
    if not re.fullmatch(r"[^@\s]+@[^@\s]+\.[^@\s]+", owner_email):
        raise PrepareError("The owner email is not valid")
    if not console_image or any(c.isspace() for c in console_image):
        raise PrepareError("A console image reference is required")
    urls = origins(address)
    jobs = oss_jobs(source_root)

    os.umask(0o077)
    root.mkdir(parents=True, mode=0o700)
    for directory in ["secrets/tls", "config", "logs"]:
        (root / directory).mkdir(parents=True, mode=0o700)
    for name, uid in [("postgres", UIDS["postgres"]), ("keycloak", UIDS["keycloak"])]:
        path = root / "data" / name
        path.mkdir(parents=True, mode=0o700)
        if os.geteuid() == 0:
            os.chown(path, uid, uid)

    def put(path: str, text: str, mode: int = 0o600, owner: int | None = None) -> None:
        target = root / path
        target.write_text(text)
        target.chmod(mode)
        if owner is not None and os.geteuid() == 0:
            os.chown(target, owner, owner)

    def env(name: str, values: dict[str, str]) -> None:
        put(f"secrets/{name}.env", "".join(f"{key}={json.dumps(value)}\n" for key, value in values.items()))

    token = lambda: secrets.token_hex(32)
    password = "".join(secrets.choice(PASSWORD_ALPHABET) for _ in range(20))
    db = {name: token() for name in ["postgres", "console", "keycloak", "workflow"]}
    org_id = str(uuid.uuid4())
    owner = {"id": str(uuid.uuid4()), "subject": str(uuid.uuid4()), "email": owner_email.lower(), "first": "Owner", "last": "Ravi"}
    client_secret = token()
    cron_secret = token()
    database_url = f"postgres://console:{db['console']}@postgres:5432/console"

    put("secrets/owner-password", password + "\n", 0o600)
    put("secrets/bootstrap.json", json.dumps({
        "issuer": urls["issuer"],
        "organization": {"id": org_id, "slug": "ravi-standalone", "name": org_name},
        "users": [{"id": owner["id"], "subject": owner["subject"], "email": owner["email"], "name": f"{owner['first']} {owner['last']}", "role": "owner"}],
    }, indent=2), 0o600, UIDS["console"])
    put("secrets/realm.json", json.dumps(realm(address, owner, client_secret, password)), 0o600, UIDS["keycloak"])
    env("postgres", {
        "POSTGRES_USER": "postgres", "POSTGRES_PASSWORD": db["postgres"], "POSTGRES_DB": "postgres",
        "POSTGRES_INITDB_ARGS": "--auth-host=scram-sha-256",
        "CONSOLE_DB_PASSWORD": db["console"], "WORKFLOW_DB_PASSWORD": db["workflow"], "KEYCLOAK_DB_PASSWORD": db["keycloak"],
    })
    env("keycloak", {"KC_DB_PASSWORD": db["keycloak"], "KC_BOOTSTRAP_ADMIN_USERNAME": "admin", "KC_BOOTSTRAP_ADMIN_PASSWORD": token()})
    env("console", {
        "NODE_ENV": "production", "NEXT_TELEMETRY_DISABLED": "1", "PORT": "3000", "HOSTNAME": "0.0.0.0",
        "DATABASE_URL": database_url, "DATABASE_URL_UNPOOLED": database_url,
        "RAVI_CONSOLE_DISABLE_LOCAL_DB_FALLBACK": "true",
        "RAVI_AUTH_MODE": "oidc", "RAVI_OIDC_ISSUER": urls["issuer"], "RAVI_OIDC_CLIENT_ID": CLIENT_ID,
        "RAVI_OIDC_CLIENT_SECRET": client_secret, "RAVI_AUTH_SECRET": token(),
        # Read at build time by images from before the runtime origin, at run time by the rest.
        "NEXT_PUBLIC_CONSOLE_URL": urls["console"], "RAVI_CONSOLE_ORIGIN": urls["console"],
        "RAVI_SINGLE_TENANT_ORGANIZATION_ID": org_id,
        "RAVI_CLI_ACCESS_TOKEN_SECRET": token(), "RAVI_BASES_CURSOR_SECRET": token(),
        "RAVI_AUTHORITY_SIGNING_KEY": authority_signing_key(),
        "CRON_SECRET": cron_secret,
        "WORKFLOW_TARGET_WORLD": "@workflow/world-postgres",
        "WORKFLOW_POSTGRES_URL": f"postgres://workflow:{db['workflow']}@postgres:5432/workflow",
        "WORKFLOW_LOCAL_BASE_URL": "http://127.0.0.1:3000",
        "WORKFLOW_POSTGRES_WORKER_CONCURRENCY": "2", "WORKFLOW_POSTGRES_MAX_POOL_SIZE": "5",
        "RAVI_PAGES_AI_ENABLED": "0",
        "NODE_EXTRA_CA_CERTS": "/run/tls/ca.crt",
    })
    env("scheduler", {"CRON_SECRET": cron_secret, "CONSOLE_INTERNAL_URL": "http://console:3000", "JOBS_FILE": "/opt/standalone/jobs.json"})

    put("config/Caddyfile", caddyfile(address), 0o444)
    put("config/jobs.json", json.dumps(jobs, indent=2) + "\n", 0o444)
    for name in ["scheduler.mjs", "postgres-init.sh"]:
        shutil.copyfile(HERE / name, root / "config" / name)
        (root / "config" / name).chmod(0o444)
    tls(root, address, tls_run)
    put("compose.json", json.dumps(compose(root, address, console_image), indent=2))

    manifest = {
        "project": PROJECT,
        "address": address,
        "consoleOrigin": urls["console"],
        "idpOrigin": urls["idp"],
        "issuer": urls["issuer"],
        "organization": {"id": org_id, "name": org_name},
        "owner": {"email": owner["email"]},
        "consoleImage": console_image,
        "sourceRevision": source_revision(source_root),
        "jobs": [job["id"] for job in jobs],
    }
    put("installation.json", json.dumps(manifest, indent=2) + "\n", 0o644)
    return {"root": str(root), **manifest, "ownerPasswordFile": str(root / "secrets/owner-password")}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--root", required=True, type=Path)
    parser.add_argument("--address", required=True)
    parser.add_argument("--source-root", type=Path, default=HERE.parent.parent)
    parser.add_argument("--console-image", required=True)
    parser.add_argument("--owner-email", default="owner@ravi.local")
    parser.add_argument("--org-name", default="Ravi Standalone")
    args = parser.parse_args(argv)
    try:
        result = prepare(args.root, args.address, args.source_root.resolve(), args.console_image, args.owner_email, args.org_name)
    except PrepareError as error:
        print(f"prepare: {error}", file=sys.stderr)
        return 2
    print(json.dumps(result))
    return 0


if __name__ == "__main__":
    sys.exit(main())
