import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";

const root = import.meta.dir;

describe("Managed Ravi host deployment", () => {
  test("keeps the provider credential in a root-owned systemd credential", () => {
    const unit = readFileSync(join(root, "ravi-managed-provider-broker.service"), "utf8");
    const installer = readFileSync(join(root, "install-managed-runtime-control.sh"), "utf8");

    expect(unit).toContain("LoadCredential=openai_api_key:/etc/ravi-provider-broker/openai-api-key");
    expect(unit).toContain("Environment=RAVI_PROVIDER_API_KEY_FILE=%d/openai_api_key");
    expect(unit).toContain("User=ravi-provider-broker");
    expect(unit).toContain("SupplementaryGroups=ravi-runtime-control");
    expect(installer).toContain('install -m 0400 -o root -g root "$provider_key_file"');
    expect(installer).not.toContain("OPENAI_API_KEY=");
  });

  test("opens the broker only to loopback and managed VM veth devices", () => {
    const firewall = readFileSync(join(root, "ravi-managed-provider-firewall"), "utf8");

    expect(firewall).toContain('iifname "lo" tcp dport 7443 accept');
    expect(firewall).toContain('iifname "rvh*" ip saddr 172.30.0.0/16 ip daddr 100.127.0.0/16 tcp dport 7443 accept');
    expect(firewall).toContain("tcp dport 7443 drop");
  });

  test("starts runtime-control only with Deck and the provider broker", () => {
    const unit = readFileSync(join(root, "managed-runtime-control.service"), "utf8");
    const installer = readFileSync(join(root, "install-managed-runtime-control.sh"), "utf8");

    expect(unit).toContain("Requires=ravi-deck-managed.service ravi-managed-provider-broker.service");
    expect(installer).toContain('/var/lib/ravi-runtime-control\n');
    expect(installer).toContain("/var/lib/ravi-runtime-control/provider-broker");
    expect(installer).toContain('chown -R root:"$runtime_user"');
    expect(installer).toContain("-type f -exec chmod 0640");
    expect(installer).toContain("systemctl is-active --quiet ravi-managed-provider-broker.service");
    expect(installer).toContain("http://127.0.0.1:7443/health");
  });
});
