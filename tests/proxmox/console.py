"""Check that PDM can open exactly the opted-in guest console, without sending keys."""

from pathlib import Path
import json
import sys

from commission import connections


def password(prefix):
    item, = [entry for entry in json.loads(Path("db.json").read_text()) if entry["title"].startswith(prefix)]
    return next(field["value"] for field in item["fields"] if field["id"] == "password")


probe = r"""
import base64, json, os, sys
from urllib.parse import urlencode
from dashboard import AGENT, Dashboard

request = json.load(sys.stdin)
client = Dashboard("management")
client.admin(request["password"])

def open_console(vmid, allowed=False):
    base = f"/api2/json/pve/remotes/{request['node']}/qemu/{vmid}/"
    conn = client.connect()
    conn.request("POST", base + "vncproxy", body=json.dumps({"websocket": True}),
                 headers={**client.headers, "Content-Type": "application/json"})
    response = conn.getresponse()
    body = response.read()
    conn.close()
    if response.status != 200:
        return {"status": response.status, "missing": b"VM.Console" in body}
    if not allowed:
        return {"status": 200}
    ticket = json.loads(body)["data"]
    query = urlencode({"port": ticket["port"], "vncticket": ticket["ticket"]})
    conn = client.connect()
    conn.request("GET", base + "vncwebsocket?" + query, headers={
        **client.headers, "Upgrade": "websocket", "Connection": "Upgrade",
        "Sec-WebSocket-Key": base64.b64encode(os.urandom(16)).decode(),
        "Sec-WebSocket-Version": "13", "Sec-WebSocket-Protocol": "binary",
    })
    ws = conn.getresponse()
    result = {"status": ws.status, "protocol": ws.getheader("Sec-WebSocket-Protocol")}
    conn.close()
    return result

owner = open_console(request["selected"], not request["withdrawn"])
other = open_console(request["outside"])
client.headers = {"Authorization": f"PDMAPIToken {AGENT}:" + request["agent"]}
assert client.api("access/permissions") == {"/resource": {"Resource.Audit": True}}
print(json.dumps([owner, other, open_console(request["selected"])]))
"""

_, services = connections(Path.cwd())
withdrawn = sys.argv[1:] == ["withdrawn"]
result = services["management"].python(probe, {
    "node": "pve1", "selected": 9199, "outside": 9102, "withdrawn": withdrawn,
    "password": password("Proxmox management console"),
    "agent": password("Proxmox management reader "),
})
assert result[0] == ({"status": 502, "missing": True} if withdrawn else {"status": 101, "protocol": "binary"})
assert result[1] == {"status": 502, "missing": True}
assert result[2]["status"] == 403
print("PDM verified withdrawn access" if withdrawn else "PDM opened only the selected console")
