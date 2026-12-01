"""Load sensor readings from CSV files."""
import csv
from dataclasses import dataclass
from datetime import datetime


@dataclass
class Reading:
    timestamp: datetime
    sensor: str
    temp_c: float
    humidity: float


def parse_row(row):
    """Turn one CSV row (a dict) into a Reading."""
    return Reading(
        timestamp=datetime.strptime(row["timestamp"], "%Y-%m-%d %H:%M"),
        sensor=row["sensor"],
        temp_c=float(row["temp_c"]),
        humidity=float(row["humidity"]),
    )


def load_readings(path):
    """Read every row of a readings CSV."""
    with open(path, newline="") as f:
        return [parse_row(row) for row in csv.DictReader(f)]
