"""Order totals for the bookshop."""
import sys
from collections import defaultdict

from shop.loader import load_orders


def totals(orders):
    """Overall totals for a list of orders."""
    revenue = sum(o.qty * o.unit_price for o in orders)
    return {
        "orders": len(orders),
        "books": sum(o.qty for o in orders),
        "revenue": round(revenue, 2),
    }


def by_customer(orders):
    """Totals per customer, e.g. {"avery": {...}, "bao": {...}}."""
    groups = defaultdict(list)
    for o in orders:
        groups[o.customer].append(o)
    return {customer: totals(os_) for customer, os_ in sorted(groups.items())}


def monthly_totals(orders):
    """Revenue per calendar month, oldest first.

    WIP - works for revenue, still need:
      * the best-selling title per month
      * decide what to do with months that have fewer than 3 orders
    """
    months = defaultdict(float)
    for o in orders:
        months[o.day.strftime("%Y-%m")] += o.qty * o.unit_price
    result = []
    for month, revenue in sorted(months.items()):
        result.append({"month": month, "revenue": round(revenue, 2)})
        # TODO best-selling title goes here
    return result


def format_totals(t):
    return f"{t['orders']} orders, {t['books']} books, revenue {t['revenue']:.2f}"


def main(argv=None):
    argv = sys.argv[1:] if argv is None else argv
    per_customer = "--by-customer" in argv
    argv = [a for a in argv if a != "--by-customer"]
    if len(argv) != 1:
        print("usage: python -m shop.invoice [--by-customer] <orders.csv>")
        return 2
    orders = load_orders(argv[0])
    print(format_totals(totals(orders)))
    if per_customer:
        for customer, t in by_customer(orders).items():
            print(f"  {customer}: {format_totals(t)}")
    # TODO --monthly flag once monthly_totals is finished
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
