import os
import tempfile
import unittest
from datetime import datetime

from station.loader import Reading, load_readings, parse_row
from station.report import format_summary, summarize
from station.upload import build_request

GOOD_CSV = """timestamp,sensor,temp_c,humidity
2026-03-02 06:00,roof-north,18.5,71
2026-03-02 06:30,courtyard,19.0,70
2026-03-02 07:00,roof-north,20.5,66
"""


def reading(temp, sensor="roof-north", when="2026-03-02 06:00"):
    return Reading(datetime.strptime(when, "%Y-%m-%d %H:%M"), sensor, temp, 70.0)


class LoaderTests(unittest.TestCase):
    def test_parse_row(self):
        row = {"timestamp": "2026-03-02 06:00", "sensor": "courtyard", "temp_c": "19.3", "humidity": "73"}
        r = parse_row(row)
        self.assertEqual(r.sensor, "courtyard")
        self.assertEqual(r.temp_c, 19.3)
        self.assertEqual(r.timestamp.hour, 6)

    def test_load_readings(self):
        with tempfile.NamedTemporaryFile("w", suffix=".csv", delete=False) as f:
            f.write(GOOD_CSV)
        try:
            self.assertEqual(len(load_readings(f.name)), 3)
        finally:
            os.unlink(f.name)


class ReportTests(unittest.TestCase):
    def test_summarize(self):
        summary = summarize([reading(18.0), reading(20.0), reading(22.0)])
        self.assertEqual(summary, {"count": 3, "min_c": 18.0, "max_c": 22.0, "mean_c": 20.0})

    def test_format_summary(self):
        text = format_summary({"count": 2, "min_c": 1.0, "max_c": 3.0, "mean_c": 2.0})
        self.assertIn("2 readings", text)


class UploadTests(unittest.TestCase):
    def test_build_request(self):
        env = {"STATION_API_URL": "https://example.invalid/api/", "STATION_API_KEY": "k", "STATION_ID": "s"}
        request = build_request({"count": 1}, env)
        self.assertEqual(request["url"], "https://example.invalid/api/summaries")
        self.assertEqual(request["headers"]["Authorization"], "Bearer k")


if __name__ == "__main__":
    unittest.main()
