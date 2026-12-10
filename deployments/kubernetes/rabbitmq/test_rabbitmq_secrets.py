"""Tests for rabbitmq_secrets.py. Run: python3 -m unittest test_rabbitmq_secrets -v"""
import base64
import hashlib
import json
import re
import unittest

import rabbitmq_secrets as rs

PASSWORDS = {
    "admin": "AdminPw0000000000000000000000000",
    "ask-aithena-agent": "AgentPw000000000000000000000000",
    "clinical-aithena": "ClinicalPw00000000000000000000",
    "ask-aithena-stomp": "StompPw000000000000000000000000",
}


def _perm(defs, user):
    return next(p for p in defs["permissions"] if p["user"] == user)


class HashTests(unittest.TestCase):
    def test_hash_roundtrip(self):
        d = base64.b64decode(rs.rabbit_password_hash("pw"))
        self.assertEqual(len(d), 36)
        self.assertEqual(hashlib.sha256(d[:4] + b"pw").digest(), d[4:])

    def test_hash_fixed_salt(self):
        salt = b"\x00\x01\x02\x03"
        expected = base64.b64encode(salt + hashlib.sha256(salt + b"pw").digest()).decode()
        self.assertEqual(rs.rabbit_password_hash("pw", salt), expected)

    def test_hash_is_salted(self):
        self.assertNotEqual(rs.rabbit_password_hash("pw"), rs.rabbit_password_hash("pw"))


class DefinitionsTests(unittest.TestCase):
    def test_definitions_without_guest(self):
        defs = rs.build_definitions(PASSWORDS, include_guest=False)
        self.assertEqual({u["name"] for u in defs["users"]}, set(PASSWORDS))
        for u in defs["users"]:
            self.assertEqual(u["hashing_algorithm"], "rabbit_password_hashing_sha256")
        dumped = json.dumps(defs)
        for pw in PASSWORDS.values():
            self.assertNotIn(pw, dumped)

    def test_definitions_with_guest(self):
        defs = rs.build_definitions(PASSWORDS, include_guest=True)
        guest = next(u for u in defs["users"] if u["name"] == "guest")
        self.assertEqual(guest["tags"], ["administrator"])
        self.assertEqual(_perm(defs, "guest")["configure"], ".*")

    def test_admin_tag_only_on_admin(self):
        defs = rs.build_definitions(PASSWORDS, include_guest=False)
        tagged = {u["name"] for u in defs["users"] if "administrator" in u["tags"]}
        self.assertEqual(tagged, {"admin"})

    def test_vhost(self):
        defs = rs.build_definitions(PASSWORDS, include_guest=False)
        self.assertEqual([v["name"] for v in defs["vhosts"]], ["/"])
        self.assertTrue(all(p["vhost"] == "/" for p in defs["permissions"]))

    def test_permissions_match_table(self):
        defs = rs.build_definitions(PASSWORDS, include_guest=False)
        stomp = _perm(defs, "ask-aithena-stomp")
        self.assertTrue(re.fullmatch(stomp["read"], "ask-aithena-exchange"))
        self.assertTrue(re.fullmatch(stomp["read"], "stomp-subscription-abc"))
        self.assertIsNone(re.fullmatch(stomp["read"], "clinical-aithena-exchange"))
        self.assertIsNone(re.fullmatch(stomp["write"], "ask-aithena-exchange"))
        self.assertIsNone(re.fullmatch(stomp["configure"], "ask-aithena-exchange"))

        agent = _perm(defs, "ask-aithena-agent")
        for name in ("ask-aithena-exchange", "ask-aithena-queue", "amq.gen-xyz"):
            self.assertTrue(re.fullmatch(agent["write"], name), name)
        self.assertTrue(re.fullmatch(agent["write"], "amq.default"))
        self.assertIsNone(re.fullmatch(agent["write"], "clinical-aithena-exchange"))

        clinical = _perm(defs, "clinical-aithena")
        self.assertTrue(re.fullmatch(clinical["configure"], "clinical-aithena-exchange"))
        self.assertTrue(re.fullmatch(clinical["read"], "amq.gen-abc"))
        self.assertIsNone(re.fullmatch(clinical["write"], "ask-aithena-exchange"))

    def test_client_named_temp_queues_allowed(self):
        # aio-pika >= 9.5 names anonymous queues client-side as amq_<uuid hex>
        # (seen live: amq_b945b3e375e648349d37d4a3bc7ac1c9); older versions get amq.gen-*.
        defs = rs.build_definitions(PASSWORDS, include_guest=False)
        for user in ("clinical-aithena", "ask-aithena-agent"):
            p = _perm(defs, user)
            for kind in ("configure", "write", "read"):
                self.assertTrue(re.fullmatch(p[kind], "amq_b945b3e375e648349d37d4a3bc7ac1c9"), (user, kind))
                self.assertTrue(re.fullmatch(p[kind], "amq.gen-JzTY20BRgKO"), (user, kind))
        stomp = _perm(defs, "ask-aithena-stomp")
        self.assertIsNone(re.fullmatch(stomp["configure"], "amq_b945b3e375e648349d37d4a3bc7ac1c9"))

    def test_exchanges(self):
        defs = rs.build_definitions(PASSWORDS, include_guest=False)
        ex = {e["name"]: e for e in defs["exchanges"]}
        self.assertEqual(set(ex), {"ask-aithena-exchange", "clinical-aithena-exchange"})
        for e in ex.values():
            self.assertEqual(e["type"], "topic")
            self.assertIs(e["durable"], True)
            self.assertIs(e["auto_delete"], False)
            self.assertIs(e["internal"], False)
            self.assertEqual(e["arguments"], {})
            self.assertEqual(e["vhost"], "/")

    def test_missing_password_rejected(self):
        partial = dict(PASSWORDS)
        del partial["clinical-aithena"]
        with self.assertRaises(KeyError):
            rs.build_definitions(partial, include_guest=False)


class UrlAndPasswordTests(unittest.TestCase):
    def test_amqps_url(self):
        self.assertEqual(
            rs.amqps_url("u", "p", "h"),
            "amqps://u:p@h:5671/?cafile=/etc/aithena-ca/ca.crt",
        )

    def test_generate_password(self):
        a, b = rs.generate_password(), rs.generate_password()
        self.assertEqual(len(a), 32)
        self.assertTrue(a.isalnum() and a.isascii())
        self.assertNotEqual(a, b)


class ManifestTests(unittest.TestCase):
    """Secrets are rendered as manifests piped to kubectl on stdin."""

    def test_secret_manifest(self):
        m = rs.secret_manifest("box", "x", {"K": "v"})
        self.assertEqual(m["kind"], "Secret")
        self.assertEqual(m["metadata"], {"name": "x", "namespace": "box",
                                         "labels": {"app.kubernetes.io/managed-by": "rabbitmq_secrets.py"}})
        self.assertEqual(m["type"], "Opaque")
        self.assertEqual(base64.b64decode(m["data"]["K"]).decode(), "v")

    def test_client_secrets(self):
        secrets = rs.client_secrets(PASSWORDS)
        by_name = {(s["metadata"]["namespace"], s["metadata"]["name"]): s for s in secrets}
        self.assertEqual(set(by_name), {
            ("box", "ask-aithena-agent-rabbitmq"),
            ("box", "ask-aithena-app-rabbitmq"),
            ("clinical-aithena", "clinical-aithena-api-rabbitmq"),
        })
        dec = lambda s, k: base64.b64decode(s["data"][k]).decode()  # noqa: E731
        self.assertEqual(
            dec(by_name[("box", "ask-aithena-agent-rabbitmq")], "RABBITMQ_URL"),
            rs.amqps_url("ask-aithena-agent", PASSWORDS["ask-aithena-agent"], "rabbitmq-service"),
        )
        self.assertEqual(
            dec(by_name[("clinical-aithena", "clinical-aithena-api-rabbitmq")], "RABBITMQ_URL"),
            rs.amqps_url("clinical-aithena", PASSWORDS["clinical-aithena"],
                         "rabbitmq-service.box.svc.cluster.local"),
        )
        app = by_name[("box", "ask-aithena-app-rabbitmq")]
        self.assertEqual(dec(app, "STOMP_LOGIN"), "ask-aithena-stomp")
        self.assertEqual(dec(app, "STOMP_PASSCODE"), PASSWORDS["ask-aithena-stomp"])

    def test_ensure_passwords_keeps_existing(self):
        existing = {"admin": "keepme"}
        out = rs.ensure_passwords(existing)
        self.assertEqual(out["admin"], "keepme")
        self.assertEqual(set(out), set(rs.USERS))
        self.assertTrue(all(len(v) == 32 for k, v in out.items() if k != "admin"))


if __name__ == "__main__":
    unittest.main()
