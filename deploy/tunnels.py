"""Reconcile explicitly declared, remotely managed Cloudflare tunnels and their public hostnames."""
import argparse
import http.client
import json
import os
from pathlib import Path
import re
import sys
from urllib.parse import urlencode

from diagnostics import http_error, provider_message, report

UUID = r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}"
LABEL = r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?"
MARKER = "homelab-tunnel-"


def require(test, message):
    if not test:
        raise ValueError(message)


def unique(pairs):
    require(len(dict(pairs)) == len(pairs), "Duplicate tunnel or configuration key")
    return dict(pairs)


def desired(source, domain, previous=None):
    require(re.fullmatch(rf"(?:{LABEL}\.)+[a-z]{{2,}}", domain), "Invalid domain")
    specs = json.loads(source.replace("{domain}", domain), object_pairs_hook=unique)
    owners = {}
    require("trial" in specs, "Keep the trial route in the inventory")
    for key, config in specs.items():
        require(re.fullmatch(LABEL, key), "Invalid tunnel name")
        rules = config["ingress"]
        require(rules and rules[-1] == {"service": "http_status:404"}, "End each tunnel with a 404")
        for rule in rules[:-1]:
            name = rule["hostname"]
            require(re.fullmatch(rf"(?:{LABEL}\.)+{re.escape(domain)}", name)
                    and name not in (f"home.{domain}", f"backup.{domain}", f"enroll.{domain}", f"backup.staging.{domain}")
                    and owners.setdefault(name, key) == key and rule["service"], "Invalid or conflicting route")
    require(specs["trial"] == {"ingress": [
        {"hostname": f"trial.{domain}", "path": "^/$", "service": "http://127.0.0.1:8080"},
        {"service": "http_status:404"}]}, "Keep the trial origin private except for its root marker")
    if previous:
        old = desired(previous, domain)
        for key in old.keys() - specs.keys():
            require(old[key]["ingress"] == [{"service": "http_status:404"}],
                    "Withdraw every hostname and deploy the 404 rule before removing a tunnel")
    return specs


def request(path, method="GET", body=None):
    conn = http.client.HTTPSConnection("api.cloudflare.com", timeout=30)
    try:
        conn.request(method, "/client/v4/" + path, json.dumps(body) if body is not None else None,
                     {"Authorization": "Bearer " + os.environ["CF_TUNNEL_API_TOKEN"], "Content-Type": "application/json"})
        reply = conn.getresponse()
        # A create whose response was lost may have no configuration yet.
        if reply.status == 404 and method == "GET" and path.endswith("/configurations"):
            return {"result": {}}
        if reply.status // 100 != 2:
            resource = "DNS records" if "dns_records" in path else "tunnel" if "cfd_tunnel" in path else "account"
            raise http_error(f"Cloudflare {method} {resource}", reply)
        response = json.load(reply)
        if response["success"] is not True:
            failure = RuntimeError("Cloudflare operation failed")
            failure.diagnostic = provider_message(response)
            raise failure
        return response
    finally:
        conn.close()


def records(api, path, **filters):
    items, page = [], 1
    while True:
        response = api(path + "?" + urlencode(dict(filters, page=page, per_page=50)))
        info, result = response["result_info"], response["result"]
        require(info["page"] == page and len(result) == info["count"], "Incomplete Cloudflare list")
        items.extend(result)
        if len(items) >= info["total_count"]:
            require(len(items) == info["total_count"], "Cloudflare list changed during lookup")
            return items
        require(result and page < 100, "Incomplete Cloudflare pagination")
        page += 1


def normalized(value):
    # Cloudflare may insert empty originRequest blocks and the default disabled warp route.
    if isinstance(value, list):
        return [normalized(x) for x in value]
    if isinstance(value, dict):
        return {k: normalized(v) for k, v in value.items()
                if not (k == "originRequest" and v == {} or k == "warp-routing" and v == {"enabled": False})}
    return value


def reconcile(api, specs, account, zone, pins, apply, trial_only=False, preflight=False):
    require(all(re.fullmatch("[a-f0-9]{32}", x) for x in (account, zone)), "Invalid Cloudflare account or zone")
    require(isinstance(pins, dict) and pins.keys() <= specs.keys() and
            all(re.fullmatch(UUID, v) for v in pins.values()) and len(set(pins.values())) == len(pins),
            "Pin each existing tunnel by its unique ID")
    base = f"accounts/{account}/cfd_tunnel"
    dns = f"zones/{zone}/dns_records"
    changes, ids = [], {}
    tunnels = records(api, base, is_deleted="false")
    # Inspect the zone once. A retired key must have withdrawn its routes
    # even when the previous deploy was interrupted or skipped entirely.
    filters = {"comment.exact": MARKER + "trial"} if trial_only else {"comment.startswith": MARKER}
    managed = {MARKER + key: [] for key in specs}
    for record in records(api, dns, **filters):
        marker = record.get("comment")
        require(marker in managed, "A managed DNS record has no declaration. Restore its key with only the 404 rule.")
        managed[marker].append(record)
    selected = set()
    for key, spec in specs.items():
        name = f"homelab-{key}-{zone}"
        marker = MARKER + key
        pinned = pins.get(key)
        matches = [t for t in tunnels if t["id"] == pinned or t["name"] == name]
        require(len(matches) <= 1 and (not pinned or matches and matches[0]["id"] == pinned),
                "Pinned tunnel missing or ambiguous")
        existing = matches[0] if matches else None
        tunnel = existing["id"] if existing else None
        if existing:
            require(re.fullmatch(UUID, tunnel) and existing.get("account_tag") == account and
                    not existing.get("deleted_at") and existing.get("config_src") == "cloudflare" and
                    existing["tun_type"] == "cfd_tunnel", "Invalid tunnel identity or configuration source")
            require(tunnel not in selected and (pinned or tunnel not in pins.values()),
                    "A tunnel cannot have two owners")
            selected.add(tunnel)
        wanted = {r["hostname"] for r in spec["ingress"][:-1]}
        current = {}
        for host in sorted(wanted):
            found = [r for r in records(api, dns, name=host) if r["type"] in ("A", "AAAA", "CNAME")]
            if found:
                record = found[0]
                require(len(found) == 1 and record["name"] == host and record["type"] == "CNAME" and
                        (record.get("comment") == marker or
                         pinned and record["content"] == f"{pinned}.cfargotunnel.com" and not record.get("comment")),
                        "Refusing a conflicting public DNS record. Pin an existing trial tunnel before adoption.")
                current[host] = record
        owned = managed[marker]
        obsolete = []
        for record in owned:
            require(record.get("comment") == marker and record["type"] == "CNAME" and
                    re.fullmatch("[a-f0-9]{32}", record["id"]), "Unexpected managed DNS record")
            if record["name"] in wanted:
                require(record["id"] == current[record["name"]]["id"], "Cloudflare DNS changed during lookup")
            else:
                require(tunnel and record["content"] == f"{tunnel}.cfargotunnel.com",
                        "Refusing to withdraw an unrecognized record")
                obsolete.append(record)
        if preflight and not existing:
            require(not current and not obsolete, "Preflight cannot replace an existing DNS route")
        if not existing:
            changes.append(key + " create")
            if not apply:
                continue
            created = api(base, "POST", {"name": name, "config_src": "cloudflare"})["result"]
            tunnel = created["id"]
            require(re.fullmatch(UUID, tunnel) and created["name"] == name and created["account_tag"] == account,
                    "Unexpected tunnel creation response")
        require(tunnel not in ids.values(), "A tunnel cannot have two owners")
        ids[key] = tunnel
        path = f"{base}/{tunnel}/configurations"
        def read():
            resource = api(path)["result"]
            require(resource.get("tunnel_id", tunnel) == tunnel, "Unexpected configuration identity")
            return resource.get("config") or {}
        actual = read() if existing else {}
        if preflight:
            require(trial_only and not obsolete, "Preflight cannot withdraw DNS records")
            require(not actual or normalized(actual) == normalized(spec),
                    "Preflight cannot replace different tunnel settings")
            require(all(record["content"] == f"{tunnel}.cfargotunnel.com" for record in current.values()),
                    "Preflight cannot repoint another tunnel")
        # A generated name alone cannot establish ownership of someone else's routes.
        if existing and not pinned and not owned and actual.get("ingress"):
            require(normalized(actual) == normalized(spec), "Pin the existing tunnel to adopt different routes")
        if normalized(actual) != normalized(spec):
            changes.append(key + " ingress")
            if apply:
                api(path, "PUT", {"config": spec})
                require(normalized(read()) == normalized(spec), "Cloudflare did not confirm tunnel configuration")
        for record in obsolete:
            changes.append(key + " withdraw DNS")
            if apply:
                old = dns + "/" + record["id"]
                require(api(old)["result"] == record, "Cloudflare DNS changed during withdrawal")
                api(old, "DELETE")
        for host in sorted(wanted):
            record = current.get(host)
            target = {"type": "CNAME", "name": host, "content": f"{tunnel}.cfargotunnel.com",
                      "proxied": True, "ttl": 1, "comment": marker}
            if record and target.items() <= record.items():
                continue
            changes.append(key + " DNS")
            if apply:
                if record:
                    require(re.fullmatch("[a-f0-9]{32}", record["id"]), "Unexpected DNS record ID")
                    api(dns + "/" + record["id"], "PATCH", target)
                else:
                    api(dns, "POST", target)
    return changes, ids


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--apply", action="store_true")
    parser.add_argument("--trial-connector", action="store_true")
    parser.add_argument("--preflight", action="store_true")
    args = parser.parse_args()
    env = os.environ
    require(env["GITHUB_REF"] == "refs/heads/main", "Use trusted main")
    domain = env.get("LAB_DOMAIN") or Path("config/domain").read_text().strip()
    specs = desired(Path("config/tunnels.json").read_text(), domain)
    pins = json.loads(env.get("CLOUDFLARE_TUNNEL_IDS") or "{}", object_pairs_hook=unique)
    require(not args.preflight or args.trial_connector, "Use preflight only for the trial connector")
    if args.trial_connector:
        specs = {"trial": specs["trial"]}
        pins = {k: v for k, v in pins.items() if k == "trial"}
    account, zone = env["CLOUDFLARE_ACCOUNT_ID"], env["CLOUDFLARE_ZONE_ID"]
    inputs = request, specs, account, zone, pins
    mode = dict(trial_only=args.trial_connector, preflight=args.preflight)
    # Refuse conflicts across the full selection before the first mutation.
    changes, ids = reconcile(*inputs, False, **mode)
    if changes:
        print("Tunnel operations requested", ", ".join(changes))
        if args.apply:
            _, ids = reconcile(*inputs, True, **mode)
            remaining, confirmed = reconcile(*inputs, False, **mode)
            require(not remaining and ids == confirmed, "Tunnel verification incomplete. Check the plan again.")
    else:
        print("All declared tunnels and DNS records match")
    if args.trial_connector:
        require(args.apply, "Verify the trial tunnel before starting a connector")
        token = request(f"accounts/{account}/cfd_tunnel/{ids['trial']}/token")["result"]
        require(re.fullmatch(r"[A-Za-z0-9+/_=-]{32,}", token), "Unexpected connector token")
        print("::add-mask::" + token, flush=True)
        with open(env["GITHUB_ENV"], "a") as stream:
            stream.write("TUNNEL_TOKEN=" + token + "\n")


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        reason = str(exc) if type(exc) is ValueError else "Check the scoped token and ID pins."
        sys.exit(report("Reconcile Cloudflare tunnels", exc, reason))
