import unittest

from a2a_contract import PATH, guarded_replies


class ReplyContractTests(unittest.TestCase):
    def setUp(self):
        self.fields = {"intent": {}, "parts": {}}
        schema = {"properties": self.fields, "additionalProperties": False}
        ref = {"$ref": "#/components/schemas/A2AReplyRequest"}
        body = {"content": {"application/json": {"schema": ref}}}
        self.document = {
            "paths": {PATH: {"post": {"requestBody": body}}},
            "components": {"schemas": {"A2AReplyRequest": schema}},
        }

    def test_legacy_deferral_is_pr_only(self):
        self.assertFalse(guarded_replies(self.document, pull_request=True))
        with self.assertRaises(ValueError):
            guarded_replies(self.document, pull_request=False)

    def test_partial_upgrade_fails(self):
        self.fields["message_id"] = {}
        with self.assertRaises(ValueError):
            guarded_replies(self.document, pull_request=True)

    def test_both_fields_enable_live_tasks(self):
        self.fields.update(message_id={}, expected_caller_message_id={})
        for pr in (True, False):
            self.assertTrue(guarded_replies(self.document, pull_request=pr))
