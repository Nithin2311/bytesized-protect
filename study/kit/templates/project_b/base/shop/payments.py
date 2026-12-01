"""Build the request that sends the daily totals to the payments provider."""
import json
import sys

from shop.config import load_env
from shop.invoice import totals
from shop.loader import load_orders


def build_request(summary, env):
    return {
        "url": env["PAYMENTS_API_URL"].rstrip("/") + "/reconciliations",
        "headers": {"Authorization": "Bearer " + env["PAYMENTS_API_KEY"]},
        "body": json.dumps({"shop": env["SHOP_ID"], "totals": summary}),
    }


def main(argv=None):
    argv = sys.argv[1:] if argv is None else argv
    if len(argv) != 1:
        print("usage: python -m shop.payments <orders.csv>")
        return 2
    request = build_request(totals(load_orders(argv[0])), load_env(".env"))
    # Dry run only: the real sender lives in the deployment repo.
    print(f"would POST {len(request['body'])} bytes to {request['url']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
