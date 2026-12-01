# bookshop-orders

Totals up online orders for the corner bookshop and sends a daily summary to
the payments provider for reconciliation.

## Layout

- `shop/loader.py` - reads order CSV files
- `shop/invoice.py` - order totals (command line entry point)
- `shop/payments.py` - builds the payments API request (settings come from `.env`)
- `shop/config.py` - tiny `.env` reader
- `data/raw/` - full order export
- `data/sample/` - small sample used during development
- `tests/` - unit tests

## Usage

```
python -m shop.invoice data/sample/orders_sample.csv
python -m unittest
```

Python 3.9+, standard library only.
