"""Build the request that sends the daily summary to the dashboard API."""
import json
import sys

from station.config import load_env
from station.loader import load_readings
from station.report import summarize


def build_request(summary, env):
    return {
        "url": env["STATION_API_URL"].rstrip("/") + "/summaries",
        "headers": {"Authorization": "Bearer " + env["STATION_API_KEY"]},
        "body": json.dumps({"station": env["STATION_ID"], "summary": summary}),
    }


def main(argv=None):
    argv = sys.argv[1:] if argv is None else argv
    if len(argv) != 1:
        print("usage: python -m station.upload <readings.csv>")
        return 2
    request = build_request(summarize(load_readings(argv[0])), load_env(".env"))
    # Dry run only: the real sender lives in the deployment repo.
    print(f"would POST {len(request['body'])} bytes to {request['url']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
