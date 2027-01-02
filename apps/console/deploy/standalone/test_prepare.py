import base64
import json
import os
import re
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

import prepare

HERE = Path(__file__).resolve().parent

REPO = Path(__file__).resolve().parents[2]


def fake_openssl(args):
    """Stands in for openssl: creates the files the real command would write."""
    for flag in ("-keyout", "-out"):
        if flag in args:
            Path(args[args.index(flag) + 1]).write_text("fake\n")


def modules(directory: Path, specs: dict) -> Path:
    for name, manifest in specs.items():
        (directory / "modules" / name).mkdir(parents=True)
        (directory / "modules" / name / "module.json").write_text(json.dumps(manifest))
    return directory


class AddressTest(unittest.TestCase):
    def test_origins(self):
        urls = prepare.origins("203.0.113.10")
        self.assertEqual(urls["console"], "https://203.0.113.10")
        self.assertEqual(urls["idp"], "https://203.0.113.10:8443")
        self.assertEqual(urls["issuer"], "https://203.0.113.10:8443/realms/ravi")

    def test_only_a_reachable_ipv4_literal(self):
        for bad in ["console.example.com", "::1", "0.0.0.0", "224.0.0.1", "10.0.0", ""]:
            with self.assertRaises(prepare.PrepareError, msg=bad):
                prepare.origins(bad)


class JobsTest(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp)

    def test_only_http_jobs_of_open_modules(self):
        source = modules(self.tmp, {
            "bases": {"id": "bases", "distribution": "oss", "jobs": [{"id": "tick", "path": "/api/internal/admin/bases/tick", "schedule": "17 * * * *"}]},
            "metrics": {"id": "metrics", "distribution": "cloud", "jobs": [{"id": "tick", "path": "/api/internal/admin/metrics/tick", "schedule": "0 9 * * *"}]},
            "mcp": {"id": "mcp", "distribution": "oss", "jobs": [{"id": "rollup", "worker": "wrangler.mcp.toml", "schedule": "0 3 * * *"}]},
            "core": {"id": "core", "distribution": "oss", "jobs": []},
        })
        self.assertEqual(prepare.oss_jobs(source), [{"id": "bases.tick", "path": "/api/internal/admin/bases/tick", "schedule": "17 * * * *"}])

    def test_no_job_is_an_error_not_a_silent_scheduler(self):
        source = modules(self.tmp, {"core": {"id": "core", "distribution": "oss", "jobs": []}})
        with self.assertRaises(prepare.PrepareError):
            prepare.oss_jobs(source)
        with self.assertRaises(prepare.PrepareError):
            prepare.oss_jobs(self.tmp / "nowhere")

    def test_a_relative_path_is_refused(self):
        source = modules(self.tmp, {"x": {"id": "x", "distribution": "oss", "jobs": [{"id": "t", "path": "api/x", "schedule": "* * * * *"}]}})
        with self.assertRaises(prepare.PrepareError):
            prepare.oss_jobs(source)

    def test_the_manifests_of_this_repository(self):
        # Guards the scheduler against drift: bases is an open module with an HTTP tick.
        ids = {job["id"] for job in prepare.oss_jobs(REPO)}
        self.assertIn("bases.tick", ids)
        self.assertNotIn("metrics.tick", ids)
        self.assertNotIn("cloud-agents.tick", ids)


class SchedulerBudgetTest(unittest.TestCase):
    """The scheduler waits for a job longer than the route says it may run, or a slow job would be called a failure."""

    def test_the_timeout_is_above_the_budget_of_every_scheduled_route(self):
        timeout_ms = int(re.search(r"DEFAULT_TIMEOUT_MS\s*=\s*([\d_]+)", (Path(__file__).parent / "scheduler.mjs").read_text()).group(1).replace("_", ""))
        checked = {}
        for job in prepare.oss_jobs(REPO):
            route = REPO / "src/app" / job["path"].lstrip("/") / "route.ts"
            self.assertTrue(route.is_file(), f"{job['id']}: no route file at {route}")
            budget = re.search(r"maxDuration\s*=\s*(\d+)", route.read_text())
            if budget:
                checked[job["id"]] = int(budget.group(1))
        self.assertTrue(checked, "no job declares a maxDuration: the check would pass on nothing")
        for job_id, seconds in checked.items():
            self.assertGreater(timeout_ms, seconds * 1000, f"{job_id} may run {seconds}s, the scheduler gives up at {timeout_ms // 1000}s")
        # The slowest routes of today, so that a change of the parsing above cannot make this test vacuous.
        self.assertEqual(max(checked.values()), 300)


class InstallationTest(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp)
        self.root = self.tmp / "install"
        self.result = prepare.prepare(self.root, "203.0.113.10", REPO, "ravi-console:test", "boss@example.com", "Acme", tls_run=fake_openssl)

    def read(self, path):
        return (self.root / path).read_text()

    def env(self, name):
        values = {}
        for line in self.read(f"secrets/{name}.env").splitlines():
            key, value = line.split("=", 1)
            values[key] = json.loads(value)
        return values

    def test_refuses_an_existing_root(self):
        with self.assertRaises(prepare.PrepareError):
            prepare.prepare(self.root, "203.0.113.10", REPO, "ravi-console:test", "boss@example.com", "Acme", tls_run=fake_openssl)

    def test_the_console_trusts_one_origin_and_one_issuer(self):
        console = self.env("console")
        self.assertEqual(console["RAVI_AUTH_MODE"], "oidc")
        self.assertEqual(console["NEXT_PUBLIC_CONSOLE_URL"], "https://203.0.113.10")
        self.assertEqual(console["RAVI_CONSOLE_ORIGIN"], "https://203.0.113.10")
        self.assertEqual(console["RAVI_OIDC_ISSUER"], "https://203.0.113.10:8443/realms/ravi")
        bootstrap = json.loads(self.read("secrets/bootstrap.json"))
        self.assertEqual(bootstrap["issuer"], console["RAVI_OIDC_ISSUER"])
        self.assertEqual(bootstrap["organization"]["id"], console["RAVI_SINGLE_TENANT_ORGANIZATION_ID"])
        self.assertEqual(bootstrap["organization"]["name"], "Acme")
        self.assertEqual([user["role"] for user in bootstrap["users"]], ["owner"])

    def test_no_workos_variable_in_the_env_files(self):
        # The standalone path is OIDC with the local IdP: none of the env files generated for the basic installation (no
        # Pages domain) names WorkOS. The end-to-end run also checks the live Console container.
        names = sorted(path.stem for path in (self.root / "secrets").glob("*.env"))
        self.assertIn("console", names)
        for name in names:
            self.assertEqual([key for key in self.env(name) if "WORKOS" in key.upper()], [], name)

    def test_realm_and_bootstrap_name_the_same_owner(self):
        realm = json.loads(self.read("secrets/realm.json"))
        bootstrap = json.loads(self.read("secrets/bootstrap.json"))
        user = realm["users"][0]
        owner = bootstrap["users"][0]
        self.assertEqual(user["id"], owner["subject"])
        self.assertEqual(user["email"], owner["email"])
        self.assertEqual(owner["email"], "boss@example.com")
        client = realm["clients"][0]
        self.assertEqual(client["redirectUris"], ["https://203.0.113.10/callback"])
        self.assertEqual(client["secret"], self.env("console")["RAVI_OIDC_CLIENT_SECRET"])

    def test_the_owner_password_is_temporary_and_only_in_its_private_file(self):
        password = self.read("secrets/owner-password").strip()
        self.assertGreaterEqual(len(password), 20)
        credential = json.loads(self.read("secrets/realm.json"))["users"][0]["credentials"][0]
        self.assertEqual(credential["value"], password)
        self.assertTrue(credential["temporary"])
        self.assertEqual((self.root / "secrets/owner-password").stat().st_mode & 0o777, 0o600)
        for public in ["installation.json", "compose.json", "config/Caddyfile", "config/jobs.json"]:
            self.assertNotIn(password, self.read(public), public)

    def test_scheduler_and_console_share_the_cron_secret(self):
        self.assertEqual(self.env("scheduler")["CRON_SECRET"], self.env("console")["CRON_SECRET"])
        self.assertGreaterEqual(len(self.env("console")["CRON_SECRET"]), 32)

    def test_the_console_gets_its_own_authority_signing_key(self):
        key = base64.b64decode(self.env("console")["RAVI_AUTHORITY_SIGNING_KEY"])
        # Ed25519 PKCS#8 DER: the RFC 8410 header and a 32-byte seed.
        self.assertEqual(key[:16], bytes.fromhex("302e0201003005" + "06032b657004220420"))
        self.assertEqual(len(key), 48)
        self.assertNotEqual(prepare.authority_signing_key(), prepare.authority_signing_key())

    def test_jobs_come_from_the_manifests(self):
        jobs = json.loads(self.read("config/jobs.json"))
        self.assertEqual({job["id"] for job in jobs}, set(self.result["jobs"]))
        self.assertIn("bases.tick", self.result["jobs"])

    def test_caddy_serves_the_console_and_the_idp_on_the_address(self):
        caddyfile = self.read("config/Caddyfile")
        self.assertIn("default_sni 203.0.113.10", caddyfile)
        self.assertIn("https://203.0.113.10 {", caddyfile)
        self.assertIn("https://203.0.113.10:8443 {", caddyfile)
        self.assertIn("reverse_proxy console:3000", caddyfile)
        self.assertIn("reverse_proxy keycloak:8080", caddyfile)

    def test_the_idp_port_serves_an_allowlist_and_refuses_any_path_with_a_semicolon(self):
        caddyfile = self.read("config/Caddyfile")
        console_site, idp_site = caddyfile.split("https://203.0.113.10:8443 {")
        self.assertNotIn("respond", console_site, "the Console site must not answer 404 for its own paths")
        # What the proxy lets through: the realm of the installation and the files its pages load. A list of what to refuse has
        # to name every form a path can take, so there is none: the admin console and the master realm are simply not on the
        # list.
        self.assertIn("@idp path /realms/ravi /realms/ravi/* /resources/* /js/* /robots.txt", idp_site)
        self.assertNotIn("admin", idp_site)
        self.assertNotIn("master", idp_site)
        # A path with a `;` is refused first, and what is not on the list falls through to a 404 at the end.
        self.assertIn('@semicolon path_regexp ";"', idp_site)
        self.assertLess(idp_site.index("handle @semicolon"), idp_site.index("handle @idp"))
        self.assertLess(idp_site.index("handle @idp"), idp_site.rindex("handle {\n  respond 404\n }"))
        # The proxy is reachable only inside the handler of the allowlist.
        self.assertEqual(idp_site.count("reverse_proxy keycloak:8080"), 1)
        self.assertGreater(idp_site.index("reverse_proxy keycloak:8080"), idp_site.index("handle @idp"))
        self.assertLess(idp_site.index("reverse_proxy keycloak:8080"), idp_site.rindex("handle {"))

    def test_the_idp_port_reads_the_path_as_the_client_wrote_it_before_anything_else(self):
        caddyfile = self.read("config/Caddyfile")
        _, idp_site = caddyfile.split("https://203.0.113.10:8443 {")
        # Caddy compares a decoded and cleaned copy of the path and sends Keycloak the original, so a rule on the original is
        # the only one that sees `a%2Fb/../..` as Keycloak does. It comes before the `;` rule and the allowlist, which can pass
        # a path to Keycloak, and it answers 404.
        self.assertIn(f" @raw_unsafe vars_regexp {{http.request.orig_uri}} `{prepare.RAW_UNSAFE}`\n", idp_site)
        self.assertIn(" handle @raw_unsafe {\n  respond 404\n }\n", idp_site)
        self.assertLess(idp_site.index("handle @raw_unsafe"), idp_site.index("handle @semicolon"))
        self.assertLess(idp_site.index("handle @raw_unsafe"), idp_site.index("handle @idp"))
        self.assertLess(idp_site.index("handle @raw_unsafe"), idp_site.index("reverse_proxy keycloak:8080"))

    def test_the_raw_path_rule_refuses_the_forms_caddy_and_keycloak_read_differently(self):
        unsafe = re.compile(prepare.RAW_UNSAFE)
        refused = [
            # The forms of the review of #158: an encoded `/` keeps a segment together for Keycloak's routing, and the `..` after
            # it climbs out of the realm. Keycloak 26.8.1 refuses them by itself; the proxy does not lean on that.
            "/realms/ravi/a%2Fb/../../master/.well-known/openid-configuration",
            "/realms/ravi/a%2fb/../../master/protocol/openid-connect/token",
            "/realms/ravi/a%2Fb%2Fc/../../../admin/master/console/",
            "/realms/ravi/a%2Fb%2Fc/%2e%2e/%2e%2e/%2e%2e/admin/master/console/",
            "/realms/ravi/a%2Fb%2Fc%2Fd/../../../../admin/realms/master/users",
            "/resources/a%2Fb/../../admin/master/console/",
            "/js/a%2Fb/../../admin/master/console/",
            "/resources/a%2Fb/../../realms/master/.well-known/openid-configuration",
            # One path for each thing the rule looks at, so that taking out any one of them fails here: an encoded `/` (in both
            # cases), `\`, `.` and `%`, a literal `\`, and a `.` or `..` segment in the middle, at the end and before a query.
            "/resources/a%2Fb/x",
            "/realms/ravi/a%2fb/x",
            "/resources/a%5Cb",
            "/resources/a%5cb",
            "/resources/a%2eb",
            "/resources/a%2Eb",
            "/resources/a%25b",
            "/realms/ravi/x%253B/",
            "/realms/ravi/..\\..\\admin/master/console/",
            "/resources/a\\b",
            "/realms/ravi/./x",
            "/js/./keycloak.js",
            "/realms/ravi/x/..",
            "/realms/ravi/x/../",
            "/realms/ravi/x/..?y=1",
            "/resources/x/.",
            "/resources/x/.?y=1",
        ]
        for path in refused:
            self.assertRegex(path, unsafe, msg=path)
        allowed = [
            "/realms/ravi",
            "/realms/ravi/.well-known/openid-configuration",
            "/realms/ravi/protocol/openid-connect/certs",
            "/realms/ravi/account/",
            "/resources/abc123/login/keycloak.v2/img/logo.svg",
            "/js/keycloak.js",
            "/robots.txt",
            # A name that only contains dots is not a `.` or `..` segment.
            "/resources/a.b/c..d/x",
            "/resources/..a/x",
            "/resources/a../x",
            # What the sign-in sends after the `?` is not looked at: a `redirect_uri` is `https%3A%2F%2F...` by design.
            "/realms/ravi/protocol/openid-connect/auth?client_id=c&redirect_uri=https%3A%2F%2F203.0.113.10%2Fapi%2Fauth%2Fcallback&state=a%2Fb",
            "/realms/ravi/protocol/openid-connect/logout?post_logout_redirect_uri=https%3A%2F%2F203.0.113.10%2F",
            "/realms/ravi/login-actions/authenticate?session_code=x%2Fy&execution=..%2F..&client_id=c",
            "/realms/ravi/protocol/openid-connect/auth?next=/../x&a=%2e%2e&b=%5C&c=%25",
        ]
        for path in allowed:
            self.assertNotRegex(path, unsafe, msg=path)

    def test_compose_networks_and_ports(self):
        compose = json.loads(self.read("compose.json"))
        services = compose["services"]
        self.assertEqual(set(services), {"postgres", "keycloak", "console", "scheduler", "proxy"})
        published = {port["published"] for port in services["proxy"]["ports"]}
        self.assertEqual(published, {"443", "8443"})
        for name in ["postgres", "keycloak", "console", "scheduler"]:
            self.assertNotIn("ports", services[name], name)
        self.assertIn("egress", services["console"]["networks"])
        for name in ["postgres", "keycloak", "scheduler"]:
            self.assertNotIn("egress", services[name]["networks"], name)
        self.assertTrue(compose["networks"]["backend"]["internal"])
        self.assertEqual(services["console"]["image"], "ravi-console:test")
        self.assertEqual(services["scheduler"]["image"], "ravi-console:test")

    def test_every_service_drops_privileges(self):
        for name, service in json.loads(self.read("compose.json"))["services"].items():
            self.assertEqual(service["cap_drop"], ["ALL"], name)
            self.assertIn("no-new-privileges:true", service["security_opt"], name)

    def test_every_bind_mount_is_inside_the_root(self):
        compose = json.loads(self.read("compose.json"))
        for name, service in compose["services"].items():
            for volume in service.get("volumes", []):
                self.assertTrue(volume["source"].startswith(str(self.root) + "/"), (name, volume["source"]))
            for env_file in service.get("env_file", []):
                self.assertTrue(env_file.startswith(str(self.root) + "/"), (name, env_file))

    def test_secrets_are_private(self):
        for path in (self.root / "secrets").glob("*"):
            if path.is_file():
                self.assertEqual(path.stat().st_mode & 0o077, 0, path.name)

    def test_the_manifest_records_what_was_installed(self):
        manifest = json.loads(self.read("installation.json"))
        self.assertEqual(manifest["address"], "203.0.113.10")
        self.assertEqual(manifest["consoleImage"], "ravi-console:test")
        self.assertEqual(manifest["issuer"], "https://203.0.113.10:8443/realms/ravi")
        self.assertIn("bases.tick", manifest["jobs"])


class PagesInstallationTest(unittest.TestCase):
    """With --pages-domain the installation also runs the Pages runtime, its object storage and a resolver."""

    DOMAIN = "pages.acme.internal"

    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp)
        self.root = self.tmp / "install"
        self.result = prepare.prepare(self.root, "203.0.113.10", REPO, "ravi-console:test", "boss@example.com", "Acme",
                                      tls_run=fake_openssl, pages_domain="Pages.Acme.Internal.", pages_image="ravi-pages:test")

    def read(self, path):
        return (self.root / path).read_text()

    def env(self, name):
        values = {}
        for line in self.read(f"secrets/{name}.env").splitlines():
            key, value = line.split("=", 1)
            values[key] = json.loads(value)
        return values

    def test_the_text_chat_is_answered_by_this_machines_ravi_and_no_model_runs(self):
        for name in ["console", "pages"]:
            values = self.env(name)
            self.assertEqual(values["RAVI_PAGES_RAVI_CHAT_ENABLED"], "1", name)
            self.assertEqual(values["RAVI_PAGES_AI_ENABLED"], "0", name)

    def test_without_pages_nothing_of_it_is_generated(self):
        root = self.tmp / "plain"
        prepare.prepare(root, "203.0.113.10", REPO, "ravi-console:test", "boss@example.com", "Acme", tls_run=fake_openssl)
        self.assertFalse((root / "config/Corefile").exists())
        self.assertFalse((root / "secrets/pages.env").exists())
        self.assertNotIn("RAVI_PAGES_HOSTED_DOMAIN", (root / "secrets/console.env").read_text())
        self.assertNotIn("RAVI_PAGES_RAVI_CHAT_ENABLED", (root / "secrets/console.env").read_text())
        self.assertNotIn("9443", (root / "config/Caddyfile").read_text())

    def test_both_the_domain_and_the_image_are_required(self):
        for kwargs in [{"pages_domain": self.DOMAIN}, {"pages_image": "ravi-pages:test"}]:
            with self.subTest(kwargs), self.assertRaises(prepare.PrepareError):
                prepare.prepare(self.tmp / "half", "203.0.113.10", REPO, "ravi-console:test", "boss@example.com", "Acme",
                                tls_run=fake_openssl, **kwargs)
            self.assertFalse((self.tmp / "half").exists())

    def test_the_domain_must_be_a_dns_name(self):
        for value in ["localhost", "203.0.113.10", "a..b", "-a.b", "pages.ravi-standalone.invalid", "under_score.test", "x" * 64 + ".test",
                      "pages.123", "pages.0x1f", "pages.1internal"]:
            with self.subTest(value), self.assertRaises(prepare.PrepareError):
                prepare.pages_domain_name(value)
        self.assertEqual(prepare.pages_domain_name("Pages.Acme.Internal."), self.DOMAIN)

    def test_the_domain_is_never_a_public_suffix(self):
        # The CA may sign for the domain and everything under it: a public suffix would let it sign strangers' sites.
        for value in ["com", "co.uk", "com.br", "github.io", "example.com", "acme.com.br", "acme.github.io", "x.ravi.page",
                      "ravi.page", "x" * 63 + "." + "y" * 63 + "." + "z" * 63 + ".internal", "home.arpa", "Home.Arpa."]:
            with self.subTest(value), self.assertRaises(prepare.PrepareError):
                prepare.pages_domain_name(value)
        for value in ["pages.example.com", "pages.acme.com.br", "pages.acme.github.io", "acme.internal", "pages.home.arpa", "acme.test"]:
            with self.subTest(value):
                self.assertEqual(prepare.pages_domain_name(value), value)

    def test_the_domain_fits_what_the_console_accepts(self):
        # src/server/console/pages/hosted-domain.ts refuses RAVI_PAGES_HOSTED_DOMAIN above 190 characters.
        label = "a" * 60
        fits = ".".join([label, label, "b" * (190 - 2 * 61 - len(".internal")), "internal"])
        self.assertEqual(len(fits), 190)
        self.assertEqual(prepare.pages_domain_name(fits), fits)
        with self.assertRaises(prepare.PrepareError):
            prepare.pages_domain_name("c" + fits)

    def test_install_checks_the_domain_with_these_rules(self):
        ok = subprocess.run(["python3", str(Path(prepare.__file__)), "--check-pages-domain", " Pages.Acme.Internal. "],
                            capture_output=True, text=True)
        self.assertEqual((ok.returncode, ok.stdout.strip()), (0, self.DOMAIN))
        refused = subprocess.run(["python3", str(Path(prepare.__file__)), "--check-pages-domain", "co.uk"], capture_output=True, text=True)
        self.assertEqual(refused.returncode, 2)
        self.assertIn("public suffix", refused.stderr)

    def test_compose_runs_pages_storage_and_resolver(self):
        compose = json.loads(self.read("compose.json"))
        services = compose["services"]
        self.assertEqual(set(services), {"postgres", "keycloak", "console", "scheduler", "proxy", "pages", "capture", "s3", "resolver"})
        self.assertEqual(services["pages"]["image"], "ravi-pages:test")
        published = {port["published"] for port in services["proxy"]["ports"]}
        self.assertEqual(published, {"443", "8443", str(prepare.STORAGE_PORT)})
        for name in ["pages", "capture", "s3", "resolver"]:
            self.assertNotIn("ports", services[name], name)
        # The storage, the resolver and the capture browser have no way out; the Pages runtime reaches the Console at the
        # address, like the Console.
        for name in ["s3", "resolver", "capture"]:
            self.assertNotIn("egress", list(services[name]["networks"]), name)
        self.assertIn("egress", services["pages"]["networks"])
        self.assertEqual(services["proxy"]["networks"]["backend"]["ipv4_address"], prepare.PROXY_IP)
        self.assertEqual(services["resolver"]["networks"]["backend"]["ipv4_address"], prepare.RESOLVER_IP)
        self.assertEqual(services["console"]["dns"], [prepare.RESOLVER_IP])
        self.assertEqual(services["pages"]["dns"], [prepare.RESOLVER_IP])
        self.assertEqual(compose["networks"]["backend"]["ipam"]["config"][0]["subnet"], prepare.BACKEND_SUBNET)
        self.assertTrue(compose["networks"]["backend"]["internal"])
        self.assertNotIn("dns", services["capture"])
        self.assertTrue((self.root / "config/chromium-seccomp.json").is_file())

    def test_only_the_capture_container_gets_the_browser_profile(self):
        services = json.loads(self.read("compose.json"))["services"]
        for name, service in services.items():
            seccomp = [opt for opt in service["security_opt"] if opt.startswith("seccomp=")]
            expected = ["seccomp=" + str(self.root / "config/chromium-seccomp.json")] if name == "capture" else []
            self.assertEqual(seccomp, expected, name)
        self.assertEqual(services["capture"]["command"], ["bun", "workers/pages/selfhost/capture-server.ts"])
        self.assertEqual(services["capture"]["networks"], ["capture"])
        self.assertNotIn("volumes", services["capture"])

    def test_the_store_is_on_a_network_of_its_own(self):
        compose = json.loads(self.read("compose.json"))
        services = compose["services"]
        self.assertTrue(compose["networks"]["storage"]["internal"])
        self.assertEqual(services["s3"]["networks"], ["storage"])
        on_storage = {name for name, service in services.items() if "storage" in list(service["networks"])}
        self.assertEqual(on_storage, {"s3", "proxy", "pages"})

    def test_the_capture_browser_is_on_a_network_of_its_own(self):
        # Its browser server tells its path to anyone who reaches it (GET /json): the network is the boundary.
        compose = json.loads(self.read("compose.json"))
        services = compose["services"]
        self.assertTrue(compose["networks"]["capture"]["internal"])
        self.assertEqual(compose["networks"]["capture"]["ipam"]["config"][0]["subnet"], prepare.CAPTURE_SUBNET)
        on_capture = {name for name, service in services.items() if "capture" in list(service["networks"])}
        self.assertEqual(on_capture, {"capture", "pages", "proxy"})
        self.assertEqual(services["proxy"]["networks"]["capture"]["ipv4_address"], prepare.CAPTURE_PROXY_IP)
        for name in ["console", "scheduler", "keycloak", "postgres", "resolver", "s3"]:
            self.assertNotIn("capture", list(services[name]["networks"]), name)

    def test_the_capture_browser_holds_no_storage_credentials(self):
        capture, pages = self.env("capture"), self.env("pages")
        self.assertEqual(set(capture), {"RAVI_PAGES_CAPTURE_WS_PATH", "RAVI_PAGES_CAPTURE_HOST_RULES", "RAVI_PAGES_BROWSER_TLS_SPKI"})
        self.assertEqual(capture["RAVI_PAGES_CAPTURE_HOST_RULES"], f"MAP *.{self.DOMAIN} {prepare.CAPTURE_PROXY_IP}")
        self.assertRegex(capture["RAVI_PAGES_CAPTURE_WS_PATH"], r"^/[0-9a-f]{64}$")
        self.assertEqual(pages["RAVI_PAGES_BROWSER_WS_ENDPOINT"], "ws://capture:9223" + capture["RAVI_PAGES_CAPTURE_WS_PATH"])
        self.assertNotIn("RAVI_PAGES_BROWSER_TLS_SPKI", pages)

    def test_every_service_still_drops_privileges_and_mounts_inside_the_root(self):
        for name, service in json.loads(self.read("compose.json"))["services"].items():
            self.assertEqual(service["cap_drop"], ["ALL"], name)
            self.assertIn("no-new-privileges:true", service["security_opt"], name)
            for volume in service.get("volumes", []):
                self.assertTrue(volume["source"].startswith(str(self.root) + "/"), (name, volume["source"]))

    def test_caddy_routes_each_site_and_the_storage(self):
        caddy = self.read("config/Caddyfile")
        self.assertIn(f"https://*.{self.DOMAIN} {{", caddy)
        self.assertIn("reverse_proxy pages:8787", caddy)
        self.assertIn(f"https://203.0.113.10:{prepare.STORAGE_PORT} {{", caddy)
        self.assertIn("reverse_proxy s3:8333", caddy)
        # The IdP rules still guard only the IdP port.
        self.assertEqual(caddy.count("@idp path"), 1)

    def test_the_resolver_answers_only_the_pages_domain(self):
        corefile = self.read("config/Corefile")
        self.assertIn(f"{self.DOMAIN}:53 {{", corefile)
        self.assertIn(f"IN A {prepare.PROXY_IP}", corefile)
        self.assertIn("rcode REFUSED", corefile)
        # Other record types inside the zone get an empty answer instead of SERVFAIL.
        zone = corefile.split(".:53", 1)[0]
        self.assertIn("template ANY ANY {\n    rcode NOERROR", zone)

    def test_console_and_pages_share_the_storage_and_the_control_token(self):
        console, pages, s3 = self.env("console"), self.env("pages"), self.env("s3")
        self.assertEqual(console["RAVI_PAGES_HOSTED_DOMAIN"], self.DOMAIN)
        self.assertEqual(pages["RAVI_PAGES_HOSTED_DOMAIN"], self.DOMAIN)
        self.assertEqual(console["RAVI_PAGES_CONTROL_TOKEN"], pages["RAVI_PAGES_CONTROL_TOKEN"])
        self.assertGreaterEqual(len(console["RAVI_PAGES_CONTROL_TOKEN"]), 64)
        self.assertNotEqual(console["RAVI_PAGES_CONTROL_TOKEN"], console["RAVI_AUTH_SECRET"])
        self.assertEqual(console["RAVI_PAGES_R2_ENDPOINT"], f"https://203.0.113.10:{prepare.STORAGE_PORT}")
        self.assertEqual(pages["RAVI_PAGES_R2_ENDPOINT"], "http://s3:8333")
        for key in ["RAVI_PAGES_R2_BUCKET", "RAVI_PAGES_R2_ACCESS_KEY_ID", "RAVI_PAGES_R2_SECRET_ACCESS_KEY"]:
            self.assertEqual(console[key], pages[key], key)
        self.assertEqual(s3["AWS_ACCESS_KEY_ID"], console["RAVI_PAGES_R2_ACCESS_KEY_ID"])
        self.assertEqual(s3["AWS_SECRET_ACCESS_KEY"], console["RAVI_PAGES_R2_SECRET_ACCESS_KEY"])
        self.assertEqual(s3["S3_BUCKET"], console["RAVI_PAGES_R2_BUCKET"])
        self.assertEqual(console["RAVI_PAGES_CAPTURE_PROVIDER"], "playwright")
        self.assertEqual(pages["RAVI_PAGES_TRUST_PROXY"], "1")
        self.assertEqual(pages["RAVI_CONSOLE_API_URL"], "https://203.0.113.10")
        self.assertEqual(len(base64.b64decode(self.env("capture")["RAVI_PAGES_BROWSER_TLS_SPKI"])), 32)

    def test_secrets_are_private(self):
        for path in (self.root / "secrets").glob("*"):
            if path.is_file():
                self.assertEqual(path.stat().st_mode & 0o077, 0, path.name)

    def test_the_organization_slug_leaves_room_for_pages_hosts(self):
        # A project's Pages host is `<org-slug>-<project-slug>`; `ravi` and `ravi-*` hosts are reserved.
        slug = json.loads(self.read("secrets/bootstrap.json"))["organization"]["slug"]
        self.assertEqual(slug, prepare.ORG_SLUG)
        self.assertFalse(slug == "ravi" or slug.startswith("ravi-"), slug)

    def test_the_manifest_records_pages(self):
        manifest = json.loads(self.read("installation.json"))
        self.assertEqual(manifest["pages"], {"domain": self.DOMAIN, "image": "ravi-pages:test",
                                             "storage": f"https://203.0.113.10:{prepare.STORAGE_PORT}"})


def openssl_is_3() -> bool:
    try:
        return subprocess.check_output(["openssl", "version"], text=True).startswith("OpenSSL 3")
    except (OSError, subprocess.CalledProcessError):
        return False


@unittest.skipUnless(openssl_is_3(), "needs OpenSSL 3 (the installer's target); LibreSSL differs")
class RealCertificateTest(unittest.TestCase):
    ADDRESS = "203.0.113.10"

    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp)
        (self.tmp / "secrets/tls").mkdir(parents=True)
        prepare.tls(self.tmp, self.ADDRESS)
        self.tls = self.tmp / "secrets/tls"

    def openssl(self, *args, check=True):
        return subprocess.run(["openssl", *args], capture_output=True, text=True, check=check)

    def verify(self, certificate, *extra):
        return self.openssl("verify", "-CAfile", str(self.tls / "ca.crt"), *extra, str(certificate), check=False)

    def rogue(self, name, san):
        """What someone holding the CA key could try: a certificate for another name, signed by the real CA."""
        (self.tls / f"{name}.cnf").write_text(f"[leaf]\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\nsubjectAltName={san}\n")
        self.openssl("req", "-new", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes",
                     "-keyout", str(self.tls / f"{name}.key"), "-out", str(self.tls / f"{name}.csr"), "-subj", "/O=Rogue")
        self.openssl("x509", "-req", "-in", str(self.tls / f"{name}.csr"), "-CA", str(self.tls / "ca.crt"), "-CAkey", str(self.tls / "ca.key"),
                     "-CAcreateserial", "-out", str(self.tls / f"{name}.crt"), "-days", "30", "-sha256",
                     "-extfile", str(self.tls / f"{name}.cnf"), "-extensions", "leaf")
        return self.tls / f"{name}.crt"

    def test_the_certificate_verifies_against_the_ca_and_carries_only_the_address(self):
        verified = self.verify(self.tls / "server.crt", "-verify_ip", self.ADDRESS)
        self.assertEqual(verified.returncode, 0, verified.stdout + verified.stderr)
        text = self.openssl("x509", "-in", str(self.tls / "server.crt"), "-noout", "-text").stdout
        self.assertIn(f"IP Address:{self.ADDRESS}", text)
        self.assertNotIn("DNS:", text)
        self.assertNotIn("127.0.0.1", text)
        self.assertIn("TLS Web Server Authentication", text)

    def test_the_ca_is_constrained_to_no_dns_name_and_not_to_an_ip(self):
        text = self.openssl("x509", "-in", str(self.tls / "ca.crt"), "-noout", "-text").stdout
        self.assertIn("X509v3 Name Constraints: critical", text)
        self.assertIn(f"DNS:{prepare.NO_DNS_NAME}", text)
        # Bun, which runs the Ravi CLI, rejects a chain with an IP name constraint (UNSUPPORTED_CONSTRAINT_TYPE): the CLI
        # could not log in to the Console. Do not add one without proving Bun accepts it (`ravi login` in the E2E does).
        constraints = text.split("X509v3 Name Constraints: critical", 1)[1].split("X509v3", 1)[0]
        self.assertNotIn("IP:", constraints)

    def test_a_stolen_ca_key_cannot_sign_for_a_named_site(self):
        for name, san, check in [
            ("another-host", "DNS:example.com", ["-verify_hostname", "example.com"]),
            ("a-subdomain", "DNS:console.plataforma.example.test", ["-verify_hostname", "console.plataforma.example.test"]),
            ("a-wildcard", "DNS:*.example.com", ["-verify_hostname", "a.example.com"]),
            ("our-ip-and-a-site", f"IP:{self.ADDRESS},DNS:example.com", ["-verify_hostname", "example.com"]),
        ]:
            with self.subTest(name):
                result = self.verify(self.rogue(name, san), *check)
                self.assertNotEqual(result.returncode, 0, f"{san} was accepted: {result.stdout}")
                self.assertIn("permitted subtree violation", result.stdout + result.stderr)


@unittest.skipUnless(openssl_is_3(), "needs OpenSSL 3 (the installer's target); LibreSSL differs")
class RealPagesCertificateTest(RealCertificateTest):
    """With a Pages domain the CA may sign for that domain too, and still for nothing else that exists."""

    DOMAIN = "pages.acme.internal"

    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp)
        (self.tmp / "secrets/tls").mkdir(parents=True)
        prepare.tls(self.tmp, self.ADDRESS, pages_domain=self.DOMAIN)
        self.tls = self.tmp / "secrets/tls"

    def test_the_certificate_verifies_against_the_ca_and_carries_only_the_address(self):
        verified = self.verify(self.tls / "server.crt", "-verify_ip", self.ADDRESS)
        self.assertEqual(verified.returncode, 0, verified.stdout + verified.stderr)
        site = self.verify(self.tls / "server.crt", "-verify_hostname", f"relatorios.{self.DOMAIN}")
        self.assertEqual(site.returncode, 0, site.stdout + site.stderr)
        text = self.openssl("x509", "-in", str(self.tls / "server.crt"), "-noout", "-text").stdout
        self.assertIn(f"IP Address:{self.ADDRESS}", text)
        self.assertIn(f"DNS:*.{self.DOMAIN}", text)
        self.assertEqual(text.count("DNS:"), 1)

    def test_the_ca_is_constrained_to_no_dns_name_and_not_to_an_ip(self):
        text = self.openssl("x509", "-in", str(self.tls / "ca.crt"), "-noout", "-text").stdout
        constraints = text.split("X509v3 Name Constraints: critical", 1)[1].split("X509v3", 1)[0]
        self.assertIn(f"DNS:{prepare.NO_DNS_NAME}", constraints)
        self.assertIn(f"DNS:{self.DOMAIN}", constraints)
        self.assertNotIn("IP:", constraints)

    def test_the_pin_is_the_key_of_the_server_certificate(self):
        pin = prepare.spki_pin(self.tls / "server.crt")
        key = self.openssl("x509", "-in", str(self.tls / "server.crt"), "-noout", "-pubkey").stdout
        der = subprocess.run(["openssl", "pkey", "-pubin", "-outform", "der"], input=key.encode(), capture_output=True, check=True).stdout
        import hashlib
        self.assertEqual(pin, base64.b64encode(hashlib.sha256(der).digest()).decode())


class HostLockCopyTest(unittest.TestCase):
    """renew-tls.sh also runs as a single copied file, so it carries host-lock.sh's functions: the two stay the same."""

    def test_renew_tls_carries_the_same_host_lock(self):
        lib = (HERE / "host-lock.sh").read_text()
        renew = (HERE / "renew-tls.sh").read_text()
        body = lib[lib.index("# open_host_lock:"):].rstrip("\n") + "\n"
        copy = renew[renew.index("# open_host_lock:"):renew.index("# --- end host-lock ---")]
        self.assertEqual(copy, body)
        for name in ("RAVI_RUN_DIR=", "RAVI_LOCK=", "RAVI_STATE_BASE=", "RAVI_UPGRADES="):
            line = next(l for l in lib.splitlines() if l.startswith(name))
            self.assertIn(line + "\n", renew)


class ReadmeBlocksTest(unittest.TestCase):
    """The README's blocks for an attempt take the host lock before they read the attempt's state."""

    def test_every_block_that_reads_the_state_locks_first(self):
        text = (HERE / "README.md").read_text()
        blocks = re.findall(r"^### ([^\n]+)\n.*?^```\n(.*?)^```$", text, flags=re.S | re.M)
        checked = 0
        for heading, body in blocks:
            if '"$A/state"' not in body:
                continue
            checked += 1
            self.assertIn("flock -n 9", body, heading)
            self.assertLess(body.index("flock -n 9"), body.index('"$A/state"'), heading)
        self.assertGreaterEqual(checked, 4)


class ModesWithoutUmaskTest(unittest.TestCase):
    """Under a directory with a default ACL the umask is ignored: every mode must come from prepare itself."""

    PUBLIC = {"installation.json": 0o644, "secrets/tls/ca.crt": 0o444, "secrets/tls/server.crt": 0o444}

    def test_nothing_is_open_to_others_when_the_umask_does_not_apply(self):
        tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, tmp)
        source = tmp / "source"
        shutil.copytree(REPO / "modules", source / "modules")
        old = os.umask(0)
        self.addCleanup(os.umask, old)
        real_umask = prepare.os.umask
        prepare.os.umask = lambda mask: 0
        self.addCleanup(setattr, prepare.os, "umask", real_umask)

        def openssl_writing_0666(args):
            fake_openssl(args)
            if "-CAcreateserial" in args:
                (Path(args[args.index("-out") + 1]).parent / "ca.srl").write_text("01\n")

        root = tmp / "install"
        prepare.prepare(root, "203.0.113.10", source, "ravi-console:a", "boss@example.com", "Acme", tls_run=openssl_writing_0666,
                        pages_domain="pages.example.test", pages_image="ravi-pages:a")
        for path in [root, *root.rglob("*")]:
            rel = path.relative_to(root).as_posix() if path != root else "."
            mode = path.stat().st_mode & 0o7777
            if path.is_dir():
                self.assertEqual(mode, 0o700, rel)
            elif rel in self.PUBLIC:
                self.assertEqual(mode, self.PUBLIC[rel], rel)
            elif rel.startswith("config/"):
                self.assertEqual(mode & 0o022, 0, rel)
            else:
                self.assertEqual(mode & 0o077, 0, rel)


class UpgradePlanTest(unittest.TestCase):
    """An upgrade asks the new bundle what it would change; any change but the images of the Console and Pages is refused."""

    def install(self, **pages):
        root = self.tmp / "install"
        prepare.prepare(root, "203.0.113.10", self.source, "ravi-console:a", "boss@example.com", "Acme", tls_run=fake_openssl, **pages)
        shutil.copyfile(root / "installation.json", root / "installed.json")
        return root

    def plan(self, root, console="ravi-console:b", **extra):
        scratch = self.tmp / f"scratch-{len(list(self.tmp.iterdir()))}"
        return prepare.upgrade_plan(root, scratch, self.source, console, tls_run=fake_openssl, **extra)

    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp)
        self.source = self.tmp / "source"
        shutil.copytree(REPO / "modules", self.source / "modules")
        self.root = self.install()

    def test_the_same_bundle_with_a_new_image_changes_only_the_images(self):
        plan = self.plan(self.root)
        self.assertEqual(plan["differences"], [])
        current = json.loads((self.root / "compose.json").read_text())
        self.assertEqual(plan["compose"]["services"]["console"]["image"], "ravi-console:b")
        self.assertEqual(plan["compose"]["services"]["scheduler"]["image"], "ravi-console:b")
        for name in ("postgres", "keycloak", "proxy"):
            self.assertEqual(plan["compose"]["services"][name], current["services"][name])
        self.assertEqual(plan["manifest"]["consoleImage"], "ravi-console:b")
        self.assertEqual(plan["manifest"]["organization"], json.loads((self.root / "installed.json").read_text())["organization"])

    def test_an_installation_without_logs_like_one_put_back_from_a_backup_is_not_refused(self):
        shutil.rmtree(self.root / "logs")
        self.assertEqual(self.plan(self.root)["differences"], [])

    def test_a_job_whose_route_changed_is_refused(self):
        manifest_path = next(self.source.glob("modules/*/module.json"))
        for path in self.source.glob("modules/*/module.json"):
            manifest = json.loads(path.read_text())
            if any("path" in job for job in manifest.get("jobs", [])):
                manifest_path = path
                break
        manifest = json.loads(manifest_path.read_text())
        for job in manifest["jobs"]:
            if "path" in job:
                job["path"] = job["path"] + "-v2"
                break
        manifest_path.write_text(json.dumps(manifest))
        self.assertIn("config/jobs.json: this bundle derives other contents", self.plan(self.root)["differences"])

    def test_another_third_party_image_is_refused(self):
        original = dict(prepare.IMAGES)
        self.addCleanup(prepare.IMAGES.update, original)
        prepare.IMAGES["keycloak"] = "quay.io/keycloak/keycloak@sha256:" + "0" * 64
        self.assertIn("compose.json: service keycloak differs (its image or its settings)", self.plan(self.root)["differences"])

    def test_a_key_this_bundle_needs_and_the_installation_lacks_is_refused(self):
        env = self.root / "secrets/console.env"
        env.write_text("".join(line + "\n" for line in env.read_text().splitlines() if not line.startswith("RAVI_BASES_CURSOR_SECRET=")))
        self.assertIn("secrets/console.env: this bundle needs RAVI_BASES_CURSOR_SECRET", self.plan(self.root)["differences"])

    def test_keys_the_installation_added_are_kept_and_not_a_difference(self):
        env = self.root / "secrets/console.env"
        env.write_text(env.read_text() + 'LOCAL_SETTING="1"\n')
        self.assertEqual(self.plan(self.root)["differences"], [])

    def test_a_file_with_another_mode_is_refused(self):
        (self.root / "config/Caddyfile").chmod(0o644)
        self.assertIn("config/Caddyfile: mode 444 in this bundle, 644 in the installation", self.plan(self.root)["differences"])

    def test_a_file_this_bundle_needs_and_the_installation_lacks_is_refused(self):
        (self.root / "config/postgres-init.sh").unlink()
        self.assertIn("config/postgres-init.sh: this bundle needs it and the installation has none", self.plan(self.root)["differences"])

    def test_two_manifests_that_disagree_are_refused(self):
        installed = json.loads((self.root / "installed.json").read_text())
        installed["consoleImage"] = "ravi-console:other"
        (self.root / "installed.json").write_text(json.dumps(installed))
        self.assertIn("installed.json and installation.json differ", self.plan(self.root)["differences"])

    def test_the_plan_does_not_change_the_installation(self):
        before = {p.relative_to(self.root).as_posix(): p.read_bytes() for p in self.root.rglob("*") if p.is_file()}
        self.plan(self.root)
        after = {p.relative_to(self.root).as_posix(): p.read_bytes() for p in self.root.rglob("*") if p.is_file()}
        self.assertEqual(before, after)

    def test_the_pages_profile_must_match(self):
        with self.assertRaises(prepare.PrepareError):
            self.plan(self.root, pages_image="ravi-pages:b")
        shutil.rmtree(self.root)
        root = self.install(pages_domain="pages.acme.internal", pages_image="ravi-pages:a")
        with self.assertRaises(prepare.PrepareError):
            self.plan(root)
        plan = self.plan(root, pages_image="ravi-pages:b")
        self.assertEqual(plan["differences"], [])
        self.assertEqual(plan["compose"]["services"]["pages"]["image"], "ravi-pages:b")
        self.assertEqual(plan["compose"]["services"]["capture"]["image"], "ravi-pages:b")
        self.assertEqual(plan["manifest"]["pages"]["image"], "ravi-pages:b")

    def test_a_pages_installation_from_before_the_ravi_chat_upgrades(self):
        shutil.rmtree(self.root)
        root = self.install(pages_domain="pages.acme.internal", pages_image="ravi-pages:a")
        for name in ("secrets/console.env", "secrets/pages.env"):
            env = root / name
            env.write_text("".join(line + "\n" for line in env.read_text().splitlines() if not line.startswith("RAVI_PAGES_RAVI_CHAT_ENABLED=")))
            self.assertNotIn("RAVI_PAGES_RAVI_CHAT_ENABLED", env.read_text())
        before = (root / "secrets/console.env").read_bytes()
        self.assertEqual(self.plan(root, pages_image="ravi-pages:b")["differences"], [])
        # The plan never writes the key: such an installation keeps the chat off until the operator adds it.
        self.assertEqual((root / "secrets/console.env").read_bytes(), before)


@unittest.skipUnless(openssl_is_3(), "needs OpenSSL 3 (the installer's target); LibreSSL differs")
class BundleTest(unittest.TestCase):
    """bundle.sh packs what the installer needs; the machine has no repository, only that archive."""

    def test_the_archive_alone_prepares_an_installation(self):
        tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, tmp)
        # A throwaway repository holding this directory and the module manifests, so the test does not depend on
        # what is committed in the real one.
        repo = tmp / "repo"
        shutil.copytree(Path(__file__).resolve().parent, repo / "deploy/standalone", ignore=shutil.ignore_patterns("__pycache__", "*.pyc"))
        for manifest in (REPO / "modules").glob("*/module.json"):
            target = repo / "modules" / manifest.parent.name / "module.json"
            target.parent.mkdir(parents=True)
            shutil.copyfile(manifest, target)
        git = ["git", "-C", str(repo), "-c", "user.name=test", "-c", "user.email=test@example.com"]
        subprocess.run([*git, "init", "-q"], check=True)
        subprocess.run([*git, "add", "-A"], check=True)
        subprocess.run([*git, "commit", "-q", "-m", "fixture"], check=True)
        revision = subprocess.check_output([*git, "rev-parse", "HEAD"], text=True).strip()

        archive = tmp / "bundle.tar.gz"
        subprocess.run(["bash", str(repo / "deploy/standalone/bundle.sh"), str(archive)], check=True, capture_output=True)
        machine = tmp / "machine"
        machine.mkdir()
        subprocess.run(["tar", "-xzf", str(archive), "-C", str(machine)], check=True)

        self.assertEqual((machine / "SOURCE_REVISION").read_text().strip(), revision)
        self.assertFalse((machine / ".git").exists())
        self.assertFalse((machine / "deploy/standalone/e2e").exists(), "the browser flows are not for the machine")
        self.assertTrue(os.access(machine / "deploy/standalone/install.sh", os.X_OK))
        self.assertTrue(os.access(machine / "deploy/standalone/bundle.sh", os.X_OK))

        root = tmp / "installation"
        subprocess.run(
            ["python3", str(machine / "deploy/standalone/prepare.py"), "--root", str(root), "--address", "203.0.113.10",
             "--source-root", str(machine), "--console-image", "ravi-console:test"],
            check=True, capture_output=True,
        )
        manifest = json.loads((root / "installation.json").read_text())
        self.assertEqual(manifest["sourceRevision"], revision)
        self.assertEqual(sorted(manifest["jobs"]), ["bases.tick", "bugs.triage", "calendar.tick", "knowledge.tick"])


if __name__ == "__main__":
    unittest.main()
