"""Defer PR scenarios only while the public API advertises its exact legacy contract."""

import json
import os
import sys

PATH = "/api/v1/identities/{agent_handle}/a2a/tasks/{task_id}/reply"


def guarded_replies(document, *, pull_request):
    body = document["paths"][PATH]["post"]["requestBody"]
    ref = body["content"]["application/json"]["schema"]["$ref"]
    if ref != "#/components/schemas/A2AReplyRequest":
        raise ValueError("Unexpected A2A reply request schema")
    schema = document["components"]["schemas"]["A2AReplyRequest"]
    fields = schema["properties"]
    if not {"intent", "parts"} <= fields.keys():
        raise ValueError("Incomplete A2A reply request")
    if {"message_id", "expected_caller_message_id"} <= fields.keys():
        return True
    if pull_request and schema.get("additionalProperties") is False and set(fields) == {"intent", "parts"}:
        return False
    raise ValueError("Live API must accept both guarded A2A reply fields")


if __name__ == "__main__":
    ready = guarded_replies(json.load(sys.stdin), pull_request=os.environ["GITHUB_EVENT_NAME"] == "pull_request")
    if not ready:
        warning = (
            "Five live A2A scenarios deferred. This API rejects message_id and "
            "expected_caller_message_id. Rerun after the API upgrade."
        )
        print(f"::warning::{warning}")
        with open(os.environ["GITHUB_STEP_SUMMARY"], "a") as summary:
            print(warning, file=summary)
    with open(os.environ["GITHUB_OUTPUT"], "a") as output:
        print(f"available={str(ready).lower()}", file=output)
