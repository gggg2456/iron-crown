#!/usr/bin/env python3
"""Upload the release asset to GitHub, bypassing poisoned DNS.

Why this exists: Windows curl (Schannel) intermittently fails large multipart
uploads with error 56, and this machine's DNS resolves github.com to 127.0.0.1.
This script pins the GitHub hosts to reachable IPs (refreshed from 8.8.8.8 when
possible) and uploads with urllib, verifying the asset digest afterwards.

Usage:
  python tools/publish/upload_asset.py --tag v3.6.1 --zip dist/IronCrown-3.6.1-win64.zip
  python tools/publish/upload_asset.py --tag v3.6.1 --zip ... --repo gggg2456/iron-crown
"""
import argparse
import base64
import hashlib
import io
import json
import os
import socket
import struct
import sys
import time
import urllib.error
import urllib.request

FALLBACK_IP = {
    "api.github.com": "20.205.243.168",
    "uploads.github.com": "20.205.243.161",
    "github.com": "20.205.243.166",
}


def dns_query(host, server="8.8.8.8", timeout=2.0):
    """Minimal A-record query over UDP so a poisoned system resolver cannot lie."""
    qid = 0x1C0D
    header = struct.pack(">HHHHHH", qid, 0x0100, 1, 0, 0, 0)
    qname = b"".join(bytes([len(p)]) + p.encode() for p in host.split(".")) + b"\x00"
    packet = header + qname + struct.pack(">HH", 1, 1)
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.settimeout(timeout)
        s.sendto(packet, (server, 53))
        data, _ = s.recvfrom(2048)
        s.close()
    except Exception:
        return None
    # answers start at the end; scan for the first A record
    if len(data) < 12:
        return None
    ancount = struct.unpack(">H", data[6:8])[0]
    if ancount == 0:
        return None
    i = 12
    while i < len(data) and data[i] != 0:      # skip question name
        i += data[i] + 1
    i += 5                                     # null + qtype + qclass
    for _ in range(ancount):
        if i >= len(data):
            break
        while i < len(data) and data[i] != 0:  # answer name (may be compressed)
            i += data[i] + 1
        i += 1
        if i + 10 > len(data):
            break
        rtype, _, _, rdlen = struct.unpack(">HHIH", data[i:i + 10])
        i += 10
        if rtype == 1 and rdlen == 4 and i + 4 <= len(data):
            return ".".join(str(b) for b in data[i:i + 4])
        i += rdlen
    return None


def resolve_hosts(verbose=True):
    table = {}
    for host, fallback in FALLBACK_IP.items():
        ip = None
        if host != "uploads.github.com":       # its alias resolves to a bad edge
            ip = dns_query(host)
        if not ip:
            ip = fallback
        table[host] = ip
        if verbose:
            print("==> dns %s -> %s" % (host, ip))
    return table


def patch_dns(table):
    original = socket.getaddrinfo

    def patched(host, port, *args, **kwargs):
        return original(table.get(host, host), port, *args, **kwargs)

    socket.getaddrinfo = patched


def token():
    path = os.path.expanduser(r"~\.ironcrown-secrets\token.json")
    with io.open(path, encoding="utf-8-sig") as f:
        return json.load(f)["access_token"]


def call(url, tok, method="GET", payload=None):
    req = urllib.request.Request("https://api.github.com" + url, method=method)
    for k, v in {
        "Authorization": "Bearer " + tok,
        "Accept": "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "iron-crown-publisher",
    }.items():
        req.add_header(k, v)
    if payload is not None:
        req.data = json.dumps(payload).encode()
        req.add_header("Content-Type", "application/json")
    with urllib.request.urlopen(req, timeout=120) as r:
        body = r.read()
    return json.loads(body or b"{}")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--repo", default="gggg2456/iron-crown")
    ap.add_argument("--tag", required=True)
    ap.add_argument("--zip", required=True)
    ap.add_argument("--meta", default=None)
    args = ap.parse_args()

    if not os.path.isfile(args.zip):
        raise SystemExit("missing zip: " + args.zip)

    patch_dns(resolve_hosts())
    tok = token()
    data = open(args.zip, "rb").read()
    digest = hashlib.sha256(data).hexdigest().upper()
    size_mb = len(data) / 1048576.0
    print("==> zip %s (%.2f MB, sha256 %s)" % (os.path.basename(args.zip), size_mb, digest[:16]))

    meta_path = args.meta or os.path.join(os.path.dirname(os.path.abspath(__file__)), "meta.json")
    meta = {}
    if os.path.isfile(meta_path):
        with io.open(meta_path, encoding="utf-8-sig") as f:
            meta = json.load(f)

    def render(text):
        return (text or "").replace("{SIZE_MB}", "%.1f" % size_mb) \
            .replace("{SHA256}", digest) \
            .replace("{LOGIN}", args.repo.split("/")[0]) \
            .replace("{REPO}", args.repo.split("/")[1])

    try:
        rel = call("/repos/%s/releases/tags/%s" % (args.repo, args.tag), tok)
        print("==> release exists: %s" % rel["id"])
    except urllib.error.HTTPError as e:
        if e.code != 404:
            raise
        rel = call("/repos/%s/releases" % args.repo, tok, "POST", {
            "tag_name": args.tag,
            "target_commitish": "main",
            "name": meta.get("releaseName", args.tag),
            "body": render(meta.get("releaseBody", "")),
            "draft": False,
            "prerelease": False,
        })
        print("==> release created: %s" % rel["id"])

    # keep the notes in sync with the real size/hash
    if meta.get("releaseBody"):
        call("/repos/%s/releases/%s" % (args.repo, rel["id"]), tok, "PATCH",
             {"body": render(meta["releaseBody"])})

    assets = call("/repos/%s/releases/%s/assets" % (args.repo, rel["id"]), tok)
    name = os.path.basename(args.zip)
    for a in assets:
        if a.get("name") == name:
            print("==> asset already present: %s" % a.get("browser_download_url"))
            return 0

    url = ("https://uploads.github.com/repos/%s/releases/%s/assets?name=%s"
           % (args.repo, rel["id"], urllib.request.quote(name)))
    last = None
    for attempt in range(1, 4):
        try:
            req = urllib.request.Request(url, data=data, method="POST")
            for k, v in {
                "Authorization": "Bearer " + tok,
                "Content-Type": "application/zip",
                "Accept": "application/vnd.github+json",
                "User-Agent": "iron-crown-publisher",
            }.items():
                req.add_header(k, v)
            with urllib.request.urlopen(req, timeout=3600) as r:
                text = r.read().decode("utf-8", "replace")
            obj = json.loads(text)
            print("==> asset uploaded: %s" % obj.get("browser_download_url"))
            break
        except Exception as e:            # noqa: BLE001 - report and retry anything
            last = e
            print("==> upload attempt %d failed: %s %s" % (attempt, type(e).__name__, str(e)[:120]))
            time.sleep(3 * attempt)
    else:
        raise SystemExit("asset upload failed after 3 attempts: %s" % last)

    rel2 = call("/repos/%s/releases/tags/%s" % (args.repo, args.tag), tok)
    ok = bool(rel2.get("assets")) and rel2["assets"][0].get("digest") == "sha256:" + digest.lower()
    print("==> digest verified: %s" % ("YES" if ok else "NO"))
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
