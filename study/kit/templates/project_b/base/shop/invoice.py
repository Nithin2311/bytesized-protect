"""Order totals for the bookshop."""
import sys

from shop.loader import load_orders


def totals(orders):
    """Overall totals for a list of orders."""
    revenue = sum(o.qty * o.unit_price for o in orders)
    return {
        "orders": len(orders),
        "books": sum(o.qty for o in orders),
        "revenue": round(revenue, 2),
    }


def format_totals(t):
    return f"{t['orders']} orders, {t['books']} books, revenue {t['revenue']:.2f}"


def main(argv=None):
    argv = sys.argv[1:] if argv is None else argv
    if len(argv) != 1:
        print("usage: python -m shop.invoice <orders.csv>")
        return 2
    print(format_totals(totals(load_orders(argv[0]))))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
