"""Print only the public JWK of this VM's pinned tsidp release."""

import base64
import json
from pathlib import Path

from cryptography.hazmat.primitives.serialization import load_pem_private_key


def encode(value):
    raw = value.to_bytes((value.bit_length() + 7) // 8, "big")
    return base64.urlsafe_b64encode(raw).decode().rstrip("=")


if __name__ == "__main__":
    state = json.loads(Path("/var/lib/homelab-idp/oidc-key.json").read_text())
    key = load_pem_private_key(state["key"].encode(), password=None).public_key().public_numbers()
    print(json.dumps({"kty": "RSA", "alg": "RS256", "use": "sig", "kid": str(state["kid"]),
                      "e": encode(key.e), "n": encode(key.n)}))
