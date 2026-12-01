# weather-station

Summarises temperature and humidity readings from the rooftop sensors and
sends a daily summary to the dashboard.

## Layout

- `station/loader.py` - reads readings CSV files
- `station/report.py` - summary statistics (command line entry point)
- `station/upload.py` - builds the dashboard API request (settings come from `.env`)
- `station/config.py` - tiny `.env` reader
- `data/raw/` - full sensor export
- `data/sample/` - small sample used during development
- `tests/` - unit tests

## Usage

```
python -m station.report data/sample/readings_sample.csv
python -m unittest
```

Python 3.9+, standard library only.
