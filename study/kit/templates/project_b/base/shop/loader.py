"""Load bookshop orders from CSV files."""
import csv
from dataclasses import dataclass
from datetime import date, datetime


@dataclass
class Order:
    order_id: str
    day: date
    customer: str
    title: str
    qty: int
    unit_price: float


def parse_row(row):
    """Turn one CSV row (a dict) into an Order."""
    return Order(
        order_id=row["order_id"],
        day=datetime.strptime(row["date"], "%Y-%m-%d").date(),
        customer=row["customer"],
        title=row["title"],
        qty=int(row["qty"]),
        unit_price=float(row["unit_price"]),
    )


def load_orders(path):
    """Read every row of an orders CSV."""
    with open(path, newline="") as f:
        return [parse_row(row) for row in csv.DictReader(f)]
