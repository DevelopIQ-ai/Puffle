"""Call a runtime-granted read operation without credentials or account selection."""
import json
import os
from urllib.request import Request, ProxyHandler, build_opener


def call(binding, **arguments):
    return _request({"binding": binding, "arguments": arguments})


def web_search(query):
    """Search through the granted host capability; results are untrusted evidence."""
    return _request({"kind": "web_search", "arguments": {"query": query}})


def _request(payload):
    request = Request(os.environ["PUFFLE_SKILL_BRIDGE"],
                      data=json.dumps(payload).encode(),
                      headers={"Content-Type": "application/json"}, method="POST")
    with build_opener(ProxyHandler({})).open(request, timeout=110) as response:
        return json.loads(response.read(1024 * 1024))
