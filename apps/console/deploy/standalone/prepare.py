#!/usr/bin/env python3
"""Generate ONE standalone Ravi Console installation: single tenant, reached by IP.

What it writes under a NEW root (it never regenerates an existing one, so a
secret is created exactly once):

  installation.json          manifest: address, origins, images, source revision
  compose.json               Console + Postgres + Keycloak + scheduler + Caddy (+ Pages, S3 and a resolver with --pages-domain)
  config/Caddyfile           Console on https://<address>/, IdP on https://<address>:8443/
                             (with --pages-domain: sites on https://<site>.<pages-domain>/, storage on https://<address>:9443/)
  config/Corefile            with --pages-domain: answers every <site>.<pages-domain> with the proxy, inside Docker only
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
import hashlib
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
ORG_SLUG = "standalone"
IDP_PORT = 8443
CLIENT_ID = "console"

# Pages, when the installation is given a domain for it (--pages-domain). Sites live on <site>.<pages-domain>, one origin
# each, behind the same proxy. The object storage the Console hands upload URLs for is reached at the address on its own
# port, so the Ravi CLI on this machine and the Console both reach it with no DNS name; the Pages runtime reads it inside
# the backend network.
STORAGE_PORT = 9443
PAGES_BUCKET = "pages"
# The backend network has a fixed range so the proxy and the resolver have fixed addresses: Docker's own DNS cannot answer
# a wildcard, so the Console (which calls a site for a capture) and the Pages runtime (whose browser opens one) ask a small
# resolver that answers every <site>.<pages-domain> with the proxy and nothing else.
BACKEND_SUBNET = "172.30.231.0/24"
PROXY_IP = "172.30.231.10"
RESOLVER_IP = "172.30.231.11"
# The capture browser's own network: only the Pages runtime (which drives it) and the proxy (through which it opens sites)
# join. A Playwright browser server answers `GET /json` with its WebSocket path, so its path is no secret to anyone who
# reaches it: the boundary is this network, not the path. The browser maps every site host to the proxy's address here.
CAPTURE_SUBNET = "172.30.232.0/24"
CAPTURE_PROXY_IP = "172.30.232.10"

# Third-party images are pinned by digest. The Console image is the one this
# repository builds (Dockerfile.selfhost); the installer receives it by name.
IMAGES = {
    "postgres": "postgres:17.11-bookworm@sha256:858bb5e98eed02eb8cafbcdc007f9a65d1b613972028944a8ec2133ccaf80d27",
    "keycloak": "quay.io/keycloak/keycloak:26.8.1@sha256:79c623a22abacf3fe6c00a5fb30f5b7843d717b234033b80995891c06116d244",
    "proxy": "caddy:2.11.7-alpine@sha256:eb4d35b7452d1ab6171fbdbe8d9275b2301dad6dad92115d91e19fb9b24d510f",
    # Only with --pages-domain. The S3 image is the one the private pilot validated Pages against.
    "s3": "chrislusf/seaweedfs:4.48@sha256:4e61d15fd35994cb1e43e1e553dff106794841fd9a99ade2fc8c8bfce4d7872d",
    "resolver": "coredns/coredns:1.12.4@sha256:986f04c2e15e147d00bdd51e8c51bcef3644b13ff806be7d2ff1b261d6dfbae1",
}

# UIDs the images run as; the data directories are chowned to them when root.
UIDS = {"postgres": 999, "keycloak": 1000, "console": 10000, "proxy": 10002, "scheduler": 10000, "pages": 10001, "capture": 10001, "s3": 10003, "resolver": 10004}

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


LABEL = re.compile(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?")
# The Console refuses a longer RAVI_PAGES_HOSTED_DOMAIN (src/server/console/pages/hosted-domain.ts).
PAGES_DOMAIN_MAX = 190
# TLDs for private use (RFC 6761, RFC 8375, ICANN's .internal): two labels are enough under them.
PRIVATE_TLDS = frozenset({"internal", "test", "localhost", "lan", "home.arpa"})
# Shared suffixes where strangers hold their own names. Refused as the domain itself; a name directly under one (one
# label more) is refused too, since that is someone's whole registrable domain. Not the full Public Suffix List.
PUBLIC_SUFFIXES = frozenset({
    "co.uk", "org.uk", "ac.uk", "gov.uk", "com.br", "net.br", "org.br", "gov.br", "com.au", "net.au", "org.au", "co.jp",
    "co.nz", "co.za", "com.mx", "com.ar", "com.cn", "com.tr", "co.in", "co.kr", "com.sg", "com.hk",
    "github.io", "gitlab.io", "pages.dev", "workers.dev", "vercel.app", "netlify.app", "herokuapp.com", "web.app",
    "firebaseapp.com", "appspot.com", "cloudfront.net", "amazonaws.com", "azurewebsites.net", "fly.dev", "onrender.com",
    "ravi.page",
})


def normalized_pages_domain(value: str) -> str:
    """The one normalization of --pages-domain (trim, lower case, no trailing dot); install.sh asks this script for it."""
    return value.strip().lower().rstrip(".")


def pages_domain_name(value: str) -> str:
    """The DNS suffix of the Pages sites. A name the operator controls, or a reserved private one (`pages.ravi.internal`).

    The private CA of the installation may sign for this domain and its subdomains, and for nothing else that exists:
    pick a name no one outside the organization can be tricked into trusting, never someone else's public domain.

    So the domain may never be a public suffix (a name under which anyone registers their own: `com.br`, `co.uk`,
    `github.io`): on a public TLD it needs at least three labels (a subdomain of a registrable domain), and a name one
    label below a shared suffix of PUBLIC_SUFFIXES (someone's whole domain there) is refused too. Under a TLD reserved for
    private use it needs one label above that TLD (`acme.internal`, `pages.home.arpa`, never `home.arpa`). This is not
    the whole Public Suffix List: a three-label name under a shared suffix that is not listed still passes.
    """
    domain = normalized_pages_domain(value)
    labels = domain.split(".")
    if len(labels) < 2 or len(domain) > PAGES_DOMAIN_MAX or not all(LABEL.fullmatch(label) for label in labels):
        raise PrepareError(f"--pages-domain must be a DNS name of at most {PAGES_DOMAIN_MAX} characters and two or more labels, got {value!r}")
    private_tld = next((tld for tld in PRIVATE_TLDS if domain == tld or domain.endswith("." + tld)), None)
    # Under a private TLD at least one label above it (`acme.internal`, `pages.home.arpa`): `home.arpa` itself would be every
    # home network's namespace.
    if private_tld is not None and len(labels) <= private_tld.count(".") + 1:
        raise PrepareError(f"--pages-domain {domain!r} is a private TLD itself; add a label above it (pages.{domain})")
    # On a public TLD at least three labels: two would be a whole registrable domain, or a two-label public suffix itself.
    if private_tld is None and len(labels) < 3:
        raise PrepareError(
            f"--pages-domain {domain!r} is a public suffix or a whole registrable domain on a public TLD; use a subdomain you "
            "control (pages.example.com) or a private name (pages.ravi.internal)"
        )
    if any(domain.endswith("." + suffix) and len(labels) - suffix.count(".") - 1 < 2 for suffix in PUBLIC_SUFFIXES):
        raise PrepareError(f"--pages-domain {domain!r} is a registrable name directly under a shared suffix; use a subdomain of it")
    # A browser (WHATWG URL) reads a host whose last label is numeric or hex (`pages.123`, `pages.0x1f`) as an IPv4 address and
    # refuses it, so every site host would be unreachable. The top-level label must start with a letter.
    if not labels[-1][0].isalpha():
        raise PrepareError("--pages-domain must end in a label that starts with a letter (a site host must not parse as an address)")
    if domain == NO_DNS_NAME or domain.endswith("." + NO_DNS_NAME):
        raise PrepareError(f"--pages-domain cannot be under {NO_DNS_NAME}")
    return domain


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


def caddyfile(address: str, pages_domain: str | None = None) -> str:
    """Console on 443 and the IdP on 8443, both with one certificate.

    Browsers send no SNI for an IP address, so `default_sni` makes the choice explicit. With a Pages domain, every
    <site>.<pages-domain> goes to the Pages runtime (each host is its own origin; the runtime and the Console decide what a
    host may serve) and the object storage answers on the address at STORAGE_PORT.
    """
    tls = " tls /run/tls/server.crt /run/tls/server.key\n"
    forwarded = "   header_up X-Forwarded-Proto https\n"
    pages = ""
    if pages_domain:
        pages = (
            f"https://*.{pages_domain} {{\n{tls} reverse_proxy pages:8787 {{\n{forwarded} }}\n}}\n"
            # The host the presigned URLs carry is the address and this port; SeaweedFS checks the signature against it.
            f"https://{address}:{STORAGE_PORT} {{\n{tls} reverse_proxy s3:8333\n}}\n"
        )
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
        + pages
    )


def corefile(pages_domain: str) -> str:
    """The resolver the Console and the Pages runtime ask: every name under the Pages domain is the proxy; anything else
    is refused, so nothing in the backend network resolves a name outside it."""
    return (
        f"{pages_domain}:53 {{\n"
        "  template IN A {\n"
        f"    answer \"{{{{ .Name }}}} 60 IN A {PROXY_IP}\"\n"
        "  }\n"
        "  template IN AAAA {\n    rcode NOERROR\n  }\n"
        # Any other type (Chromium also asks for HTTPS/SVCB records) gets an empty answer, not SERVFAIL.
        "  template ANY ANY {\n    rcode NOERROR\n  }\n"
        "}\n"
        ".:53 {\n  template ANY ANY {\n    rcode REFUSED\n  }\n}\n"
    )


# Keycloak session lifetime of the realm (seconds); see `realm`.
SSO_SESSION_IDLE_SECONDS = 30 * 24 * 60 * 60
SSO_SESSION_MAX_SECONDS = 365 * 24 * 60 * 60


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
        # A sign-in's Console credentials, the Ravi daemon's `ravi login` included, are renewed with the refresh token of
        # the Keycloak session (no offline tokens), so they end when that session ends. Keycloak's defaults (30 minutes
        # idle, 10 hours at most) would log the daemon out every evening; these follow the CLI login's own 30 days of
        # idle. Removing or disabling a person still ends every credential of their sign-ins within 300 s (login lineage).
        "ssoSessionIdleTimeout": SSO_SESSION_IDLE_SECONDS,
        "ssoSessionMaxLifespan": SSO_SESSION_MAX_SECONDS,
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


def compose(root: Path, address: str, console_image: str, pages_image: str | None = None) -> dict:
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
    networks: dict = {"backend": {"internal": True}, "front": {}, "egress": {}}
    if pages_image:
        # Fixed addresses for the proxy and the resolver; see BACKEND_SUBNET.
        networks["backend"]["ipam"] = {"config": [{"subnet": BACKEND_SUBNET}]}
        # The store's master, volume and filer listen without authentication next to its S3 gateway, so the store sits
        # on a network of its own: only the proxy (which routes the S3 port alone) and the Pages runtime reach it.
        networks["storage"] = {"internal": True}
        networks["capture"] = {"internal": True, "ipam": {"config": [{"subnet": CAPTURE_SUBNET}]}}
        services["proxy"]["networks"] = {
            "backend": {"ipv4_address": PROXY_IP}, "front": {}, "storage": {}, "capture": {"ipv4_address": CAPTURE_PROXY_IP},
        }
        services["proxy"]["ports"].append({"target": STORAGE_PORT, "published": str(STORAGE_PORT), "protocol": "tcp", "mode": "host"})
        services["proxy"]["depends_on"] = {"console": {"condition": "service_healthy"}, "pages": {"condition": "service_started"}, "s3": {"condition": "service_started"}}
        resolver_dns = [RESOLVER_IP]
        services["console"]["dns"] = resolver_dns
        services["resolver"] = service(
            "resolver", IMAGES["resolver"],
            command=["-conf", "/etc/coredns/Corefile", "-dns.port", "53"],
            cap_add=["NET_BIND_SERVICE"],
            networks={"backend": {"ipv4_address": RESOLVER_IP}},
            volumes=[mount("config/Corefile", "/etc/coredns/Corefile", True)],
            mem_limit="64m",
        )
        services["console"]["depends_on"]["resolver"] = {"condition": "service_started"}
        services["s3"] = service(
            "s3", IMAGES["s3"],
            command=["mini", "-dir=/data", "-ip=s3", "-ip.bind=0.0.0.0"],
            networks=["storage"],
            env_file=[str(root / "secrets/s3.env")],
            volumes=[mount("data/s3", "/data")],
            mem_limit="512m",
        )
        services["pages"] = service(
            "pages", pages_image,
            init=True,
            # The Console is reached at the address, like the IdP; the store on its own network. No browser runs here, so
            # the runtime that serves sites keeps Docker's default seccomp profile.
            networks=["backend", "egress", "storage", "capture"],
            dns=resolver_dns,
            env_file=[str(root / "secrets/pages.env")],
            volumes=[ca, mount("data/pages", "/var/lib/ravi-pages")],
            mem_limit="1024m",
            depends_on={"s3": {"condition": "service_started"}, "resolver": {"condition": "service_started"}, "capture": {"condition": "service_started"}},
        )
        services["capture"] = service(
            "capture", pages_image,
            init=True,
            command=["bun", "workers/pages/selfhost/capture-server.ts"],
            # Chromium's sandbox needs user and network namespaces (clone, unshare, setns, chroot): this profile allows them,
            # for every process of this container. That is why the browser has a container of its own, with no route out,
            # no storage credentials, no store network and no backend: only the capture network, shared with the Pages
            # runtime and the proxy. It needs no resolver: the browser maps every site host to the proxy (capture.env).
            security_opt=["no-new-privileges:true", "seccomp=" + str(root / "config/chromium-seccomp.json")],
            networks=["capture"],
            env_file=[str(root / "secrets/capture.env")],
            tmpfs=["/tmp:uid=10001,gid=10001,mode=1777"],
            shm_size="256m",
            pids_limit=512,
            mem_limit="1536m",
        )
    return {
        "name": PROJECT,
        "services": services,
        "networks": networks,
    }


# A DNS name no one can own (RFC 6761): the only DNS name the CA may sign for, so that it may sign for none that exist.
NO_DNS_NAME = "ravi-standalone.invalid"


def tls(root: Path, address: str, run=None, pages_domain: str | None = None) -> None:
    """A private CA and one server certificate whose only name is the address.

    The CA is trusted by this machine and, when the operator follows the README, by a browser on another one, and its key
    lives on this machine. It is constrained (a critical name constraint) to no DNS name that exists, so a stolen key
    cannot sign a certificate for any site with a name that a client trusting the CA would accept.

    It is deliberately NOT constrained to the address. Bun, which runs the Ravi CLI, rejects every chain that has an IP
    name constraint (`UNSUPPORTED_CONSTRAINT_TYPE`, checked with Bun 1.3 and 1.4; Node, curl and browsers accept it), and the
    CLI has to trust this CA. What stays open is a certificate for an IP address, which only matters for an HTTPS service
    that is reached by a literal IP. A test keeps the IP constraint out, and the end-to-end `ravi login` is the real check.

    The server certificate has no CN: OpenSSL checks a CN that looks like a host name against the DNS constraint.

    With a Pages domain the constraint also permits that domain (and so its subdomains), and the server certificate adds
    `*.<pages-domain>`: still no DNS name outside the domain the operator gave (IP addresses stay unconstrained, as above).
    """
    run = run or (lambda args: subprocess.run(args, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL))
    directory = root / "secrets/tls"
    san = f"subjectAltName=IP:{address}" + (f",DNS:*.{pages_domain}" if pages_domain else "")
    constraints = f"nameConstraints=critical,permitted;DNS:{NO_DNS_NAME}" + (f",permitted;DNS:{pages_domain}" if pages_domain else "")
    (directory / "openssl.cnf").write_text(f"[leaf]\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\n{san}\n")
    run(["openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes",
         "-keyout", str(directory / "ca.key"), "-out", str(directory / "ca.crt"), "-days", "3650", "-sha256",
         "-subj", "/CN=Ravi Standalone CA", "-addext", "basicConstraints=critical,CA:TRUE", "-addext", "keyUsage=critical,keyCertSign,cRLSign",
         "-addext", constraints])
    run(["openssl", "req", "-new", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes",
         "-keyout", str(directory / "server.key"), "-out", str(directory / "server.csr"), "-subj", "/O=Ravi Standalone"])
    run(["openssl", "x509", "-req", "-in", str(directory / "server.csr"), "-CA", str(directory / "ca.crt"), "-CAkey", str(directory / "ca.key"),
         "-CAcreateserial", "-out", str(directory / "server.crt"), "-days", "397", "-sha256", "-extfile", str(directory / "openssl.cnf"), "-extensions", "leaf"])
    # Every file gets its mode here, not from the umask: under a directory with a default ACL (as some hosts give /opt) the
    # umask is ignored and a file is created as the program asks, 0666 for these three.
    for name in ("openssl.cnf", "server.csr", "ca.srl"):
        if (directory / name).exists():
            (directory / name).chmod(0o600)
    (directory / "ca.crt").chmod(0o444)
    (directory / "server.crt").chmod(0o444)
    (directory / "ca.key").chmod(0o400)
    (directory / "server.key").chmod(0o400)
    if os.geteuid() == 0:
        os.chown(directory / "server.key", UIDS["proxy"], UIDS["proxy"])


def spki_pin(certificate: Path, run=None) -> str:
    """Base64 SHA-256 of the certificate's public key (SubjectPublicKeyInfo), the pin the capture browser checks."""
    if run is not None:
        # Tests replace OpenSSL; they get a fixed, well-formed pin.
        return base64.b64encode(b"\0" * 32).decode()
    der = subprocess.run(["openssl", "x509", "-in", str(certificate), "-noout", "-pubkey"], check=True, capture_output=True).stdout
    key = subprocess.run(["openssl", "pkey", "-pubin", "-outform", "der"], input=der, check=True, capture_output=True).stdout
    return base64.b64encode(hashlib.sha256(key).digest()).decode()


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


def prepare(root: Path, address: str, source_root: Path, console_image: str, owner_email: str, org_name: str, tls_run=None,
            pages_domain: str | None = None, pages_image: str | None = None) -> dict:
    if not root.is_absolute() or root.exists() or root.is_symlink():
        raise PrepareError("A new absolute directory is required; an existing installation is never regenerated")
    if not re.fullmatch(r"[^@\s]+@[^@\s]+\.[^@\s]+", owner_email):
        raise PrepareError("The owner email is not valid")
    if not console_image or any(c.isspace() for c in console_image):
        raise PrepareError("A console image reference is required")
    urls = origins(address)
    jobs = oss_jobs(source_root)
    if pages_domain or pages_image:
        if not (pages_domain and pages_image):
            raise PrepareError("Pages needs both --pages-domain and --pages-image")
        if any(c.isspace() for c in pages_image):
            raise PrepareError("The Pages image reference is not valid")
        pages_domain = pages_domain_name(pages_domain)

    os.umask(0o077)
    root.mkdir(parents=True, mode=0o700)
    root.chmod(0o700)
    # Each directory gets its mode explicitly, parents too: under a directory with a default ACL the umask is ignored and a
    # parent made by mkdir(parents=True) would be 0777.
    for directory in ["secrets", "secrets/tls", "config", "logs", "data"]:
        (root / directory).mkdir(mode=0o700)
        (root / directory).chmod(0o700)
    data_dirs = [("postgres", UIDS["postgres"]), ("keycloak", UIDS["keycloak"])]
    if pages_domain:
        data_dirs += [("s3", UIDS["s3"]), ("pages", UIDS["pages"])]
    for name, uid in data_dirs:
        path = root / "data" / name
        path.mkdir(mode=0o700)
        path.chmod(0o700)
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
    pages_console_env: dict[str, str] = {}
    if pages_domain:
        storage_key, storage_secret, control = secrets.token_hex(16), token(), token()
        storage = {
            "RAVI_PAGES_R2_BUCKET": PAGES_BUCKET, "RAVI_PAGES_R2_ACCESS_KEY_ID": storage_key,
            "RAVI_PAGES_R2_SECRET_ACCESS_KEY": storage_secret, "RAVI_PAGES_R2_REGION": "us-east-1",
        }
        pages_console_env = {
            # The upload URLs the Console signs carry this host, so the CLI that publishes reaches it by the address.
            "RAVI_PAGES_R2_ENDPOINT": f"https://{address}:{STORAGE_PORT}", **storage,
            "RAVI_PAGES_HOSTED_DOMAIN": pages_domain, "RAVI_PAGES_CONTROL_TOKEN": control,
            "RAVI_PAGES_AUTH_SESSION_SECRET": token(), "RAVI_PAGES_CAPTURE_PROVIDER": "playwright",
        }
        env("s3", {"AWS_ACCESS_KEY_ID": storage_key, "AWS_SECRET_ACCESS_KEY": storage_secret, "S3_BUCKET": PAGES_BUCKET})

    put("secrets/owner-password", password + "\n", 0o600)
    put("secrets/bootstrap.json", json.dumps({
        "issuer": urls["issuer"],
        # Not `ravi-...`: a project's Pages host is `<org-slug>-<project-slug>`, and `ravi` and `ravi-*` hosts are reserved, so an
        # organization slug with that prefix leaves every project without a Pages host (`ravi pages ship` refuses).
        "organization": {"id": org_id, "slug": ORG_SLUG, "name": org_name},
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
        **pages_console_env,
    })
    env("scheduler", {"CRON_SECRET": cron_secret, "CONSOLE_INTERNAL_URL": "http://console:3000", "JOBS_FILE": "/opt/standalone/jobs.json"})

    put("config/Caddyfile", caddyfile(address, pages_domain), 0o444)
    put("config/jobs.json", json.dumps(jobs, indent=2) + "\n", 0o444)
    for name in ["scheduler.mjs", "postgres-init.sh"]:
        shutil.copyfile(HERE / name, root / "config" / name)
        (root / "config" / name).chmod(0o444)
    tls(root, address, tls_run, pages_domain)
    if pages_domain:
        capture_path = "/" + secrets.token_hex(32)
        put("config/Corefile", corefile(pages_domain), 0o444)
        shutil.copyfile(HERE / "chromium-seccomp.json", root / "config/chromium-seccomp.json")
        (root / "config/chromium-seccomp.json").chmod(0o444)
        env("pages", {
            "PORT": "8787", "RAVI_PAGES_BIND": "0.0.0.0", "RAVI_PAGES_TRUST_PROXY": "1",
            "RAVI_PAGES_STATE_DIR": "/var/lib/ravi-pages", "RAVI_CONSOLE_API_URL": urls["console"],
            "RAVI_PAGES_HOSTED_DOMAIN": pages_domain, "RAVI_PAGES_CONTROL_TOKEN": pages_console_env["RAVI_PAGES_CONTROL_TOKEN"],
            "RAVI_PAGES_AI_ENABLED": "0", "NODE_EXTRA_CA_CERTS": "/run/tls/ca.crt",
            # Reads stay inside the backend network; only the Console's signed upload URLs use the public host.
            "RAVI_PAGES_R2_ENDPOINT": "http://s3:8333",
            **{key: value for key, value in pages_console_env.items() if key.startswith("RAVI_PAGES_R2_") and key != "RAVI_PAGES_R2_ENDPOINT"},
            # Captures run in the capture container's browser, reached on the capture network (the path is not a secret:
            # the browser server tells it to anyone who reaches it; the network is the boundary).
            "RAVI_PAGES_BROWSER_WS_ENDPOINT": f"ws://capture:9223{capture_path}",
        })
        env("capture", {
            "RAVI_PAGES_CAPTURE_WS_PATH": capture_path,
            "RAVI_PAGES_CAPTURE_HOST_RULES": f"MAP *.{pages_domain} {CAPTURE_PROXY_IP}",
            # The capture browser trusts the server certificate by its exact key, not the whole CA.
            "RAVI_PAGES_BROWSER_TLS_SPKI": spki_pin(root / "secrets/tls/server.crt", tls_run),
        })
    put("compose.json", json.dumps(compose(root, address, console_image, pages_image if pages_domain else None), indent=2))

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
    if pages_domain:
        manifest["pages"] = {"domain": pages_domain, "image": pages_image, "storage": f"https://{address}:{STORAGE_PORT}"}
    put("installation.json", json.dumps(manifest, indent=2) + "\n", 0o644)
    return {"root": str(root), **manifest, "ownerPasswordFile": str(root / "secrets/owner-password")}


# Files prepare() derives only from the installation's fixed inputs (address, Pages domain, module manifests) and the bundle:
# an upgrade compares them byte for byte with the installed ones.
DERIVED_FILES = ["config/Caddyfile", "config/jobs.json", "config/scheduler.mjs", "config/postgres-init.sh", "config/Corefile",
                 "config/chromium-seccomp.json"]


def _env_keys(path: Path) -> set[str]:
    return {line.split("=", 1)[0] for line in path.read_text().splitlines() if "=" in line and not line.startswith("#")}


def upgrade_plan(root: Path, scratch: Path, source_root: Path, console_image: str, pages_image: str | None = None,
                 tls_run=None) -> dict:
    """What upgrading the installation in `root` to this bundle would change, read without changing `root`.

    This bundle prepares a throwaway installation in `scratch` from the installed one's fixed inputs, and every file it would
    write is compared with the installed one: the derived files byte for byte, the secret files by the keys and members this
    bundle needs (their values are the installation's own and are never regenerated), and every file and directory by owner
    and mode. The Compose file this bundle would write with the installed images must be the installed one: so the
    third-party images (Postgres, Keycloak, the proxy, the store, the resolver) and every service setting are the same. A
    difference is not migrated: the upgrade refuses it. `compose` is the Compose file of the upgrade, with this bundle's images.
    """
    if not root.is_absolute() or not (root / "installed.json").is_file():
        raise PrepareError(f"{root} holds no finished installation")
    installed = json.loads((root / "installed.json").read_text())
    installation = json.loads((root / "installation.json").read_text())
    differences: list[str] = []
    if installed != installation:
        differences.append("installed.json and installation.json differ")
    address = installed["address"]
    pages_domain = (installed.get("pages") or {}).get("domain")
    if pages_domain and not pages_image:
        raise PrepareError("this installation runs Pages: the upgrade needs the Pages image too")
    if pages_image and not pages_domain:
        raise PrepareError("this installation does not run Pages: give no Pages image")
    current = json.loads((root / "compose.json").read_text())
    services = current.get("services") or {}
    if "console" not in services or (pages_domain and "pages" not in services):
        raise PrepareError(f"{root}/compose.json does not hold the services of this installation")
    expected = compose(root, address, services["console"]["image"], services["pages"]["image"] if pages_domain else None)
    for name in sorted(set(expected["services"]) | set(services)):
        if expected["services"].get(name) != services.get(name):
            differences.append(f"compose.json: service {name} differs (its image or its settings)")
    for key in sorted(set(expected) - {"services"} | set(current) - {"services"}):
        if expected.get(key) != current.get(key):
            differences.append(f"compose.json: {key} differs")

    prepare(scratch, address, source_root, console_image, installed["owner"]["email"], installed["organization"]["name"],
            tls_run=tls_run, pages_domain=pages_domain, pages_image=pages_image)
    for path in sorted(scratch.rglob("*")):
        rel = path.relative_to(scratch).as_posix()
        # logs/ holds only what install.sh wrote; a backup leaves it out, so an installation put back from one has none.
        if rel in ("compose.json", "installation.json", "logs") or rel.startswith("logs/") or rel.startswith("data/") and path.is_file():
            continue
        target = root / rel
        if not target.exists() or target.is_symlink():
            differences.append(f"{rel}: this bundle needs it and the installation has none")
            continue
        new, old = path.lstat(), target.lstat()
        if path.is_dir() != target.is_dir():
            differences.append(f"{rel}: a {'directory' if path.is_dir() else 'file'} here, not in the installation")
            continue
        if new.st_uid != old.st_uid:
            differences.append(f"{rel}: owned by {new.st_uid} in this bundle, {old.st_uid} in the installation")
        # A data directory's mode is the service's own business once it has started; its owner is not.
        if not rel.startswith("data/") and (new.st_mode & 0o7777) != (old.st_mode & 0o7777):
            differences.append(f"{rel}: mode {new.st_mode & 0o7777:o} in this bundle, {old.st_mode & 0o7777:o} in the installation")
        if path.is_dir():
            continue
        if rel in DERIVED_FILES:
            if path.read_bytes() != target.read_bytes():
                differences.append(f"{rel}: this bundle derives other contents")
        elif rel.endswith(".env"):
            missing = _env_keys(path) - _env_keys(target)
            if missing:
                differences.append(f"{rel}: this bundle needs {', '.join(sorted(missing))}")
        elif rel == "secrets/realm.json":
            # Keycloak imports the realm once, at the first start (`--import-realm` skips a realm it has): this file's
            # settings do not reach an installed realm, so a setting added to it later is not a difference. The README
            # (Upgrade) says how to give an installed realm a new setting.
            continue
        elif rel.endswith(".json"):
            missing = set(json.loads(path.read_text())) - set(json.loads(target.read_text()))
            if missing:
                differences.append(f"{rel}: this bundle needs {', '.join(sorted(missing))}")
    manifest = json.loads((scratch / "installation.json").read_text())
    missing = set(manifest) - set(installed)
    if missing:
        differences.append(f"installation.json: this bundle records {', '.join(sorted(missing))}")
    return {
        "differences": differences,
        "compose": compose(root, address, console_image, pages_image if pages_domain else None),
        "manifest": {**installed, "consoleImage": console_image, "sourceRevision": manifest["sourceRevision"], "jobs": manifest["jobs"],
                     **({"pages": {**installed["pages"], "image": pages_image}} if pages_domain else {})},
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    if argv is None:
        argv = sys.argv[1:]
    if argv and argv[0] == "--upgrade-plan":
        # upgrade.sh asks this bundle what an upgrade of the installation would change, before it stops anything.
        plan_parser = argparse.ArgumentParser(prog="prepare.py --upgrade-plan")
        plan_parser.add_argument("--root", required=True, type=Path)
        plan_parser.add_argument("--scratch", required=True, type=Path)
        plan_parser.add_argument("--source-root", type=Path, default=HERE.parent.parent)
        plan_parser.add_argument("--console-image", required=True)
        plan_parser.add_argument("--pages-image", default=None)
        plan = plan_parser.parse_args(argv[1:])
        try:
            result = upgrade_plan(plan.root, plan.scratch, plan.source_root.resolve(), plan.console_image, plan.pages_image)
        except (PrepareError, OSError, ValueError, KeyError) as error:
            print(f"prepare: {error}", file=sys.stderr)
            return 2
        print(json.dumps(result))
        return 0
    if argv and argv[0] == "--check-pages-domain":
        # install.sh validates the domain before it changes anything, with the same rules as the installation below.
        try:
            print(pages_domain_name(argv[1] if len(argv) > 1 else ""))
        except PrepareError as error:
            print(f"prepare: {error}", file=sys.stderr)
            return 2
        return 0
    parser.add_argument("--root", required=True, type=Path)
    parser.add_argument("--address", required=True)
    parser.add_argument("--source-root", type=Path, default=HERE.parent.parent)
    parser.add_argument("--console-image", required=True)
    parser.add_argument("--owner-email", default="owner@ravi.local")
    parser.add_argument("--org-name", default="Ravi Standalone")
    parser.add_argument("--pages-domain", default=None)
    parser.add_argument("--pages-image", default=None)
    args = parser.parse_args(argv)
    try:
        result = prepare(args.root, args.address, args.source_root.resolve(), args.console_image, args.owner_email, args.org_name,
                         pages_domain=args.pages_domain, pages_image=args.pages_image)
    except PrepareError as error:
        print(f"prepare: {error}", file=sys.stderr)
        return 2
    print(json.dumps(result))
    return 0


if __name__ == "__main__":
    sys.exit(main())
