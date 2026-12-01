import os
import tempfile
import unittest
from datetime import date

from shop.invoice import format_totals, totals
from shop.loader import Order, load_orders, parse_row
from shop.payments import build_request

GOOD_CSV = """order_id,date,customer,title,qty,unit_price
O-1,2026-01-05,avery,Small Boats,1,12.75
O-2,2026-01-05,bao,Bread at Home,2,24.00
O-3,2026-01-06,avery,Tide Tables 2026,1,9.00
"""


def order(qty, price, customer="avery", day=date(2026, 1, 5)):
    return Order("O-x", day, customer, "Small Boats", qty, price)


class LoaderTests(unittest.TestCase):
    def test_parse_row(self):
        row = {"order_id": "O-9", "date": "2026-01-05", "customer": "bao",
               "title": "Small Boats", "qty": "2", "unit_price": "12.75"}
        o = parse_row(row)
        self.assertEqual(o.customer, "bao")
        self.assertEqual(o.qty, 2)
        self.assertEqual(o.day.month, 1)

    def test_load_orders(self):
        with tempfile.NamedTemporaryFile("w", suffix=".csv", delete=False) as f:
            f.write(GOOD_CSV)
        try:
            self.assertEqual(len(load_orders(f.name)), 3)
        finally:
            os.unlink(f.name)


class InvoiceTests(unittest.TestCase):
    def test_totals(self):
        t = totals([order(1, 10.0), order(2, 5.0), order(1, 2.5)])
        self.assertEqual(t, {"orders": 3, "books": 4, "revenue": 22.5})

    def test_format_totals(self):
        text = format_totals({"orders": 2, "books": 3, "revenue": 30.0})
        self.assertIn("2 orders", text)


class PaymentsTests(unittest.TestCase):
    def test_build_request(self):
        env = {"PAYMENTS_API_URL": "https://example.invalid/v1/", "PAYMENTS_API_KEY": "k", "SHOP_ID": "s"}
        request = build_request({"orders": 1}, env)
        self.assertEqual(request["url"], "https://example.invalid/v1/reconciliations")
        self.assertEqual(request["headers"]["Authorization"], "Bearer k")


if __name__ == "__main__":
    unittest.main()
