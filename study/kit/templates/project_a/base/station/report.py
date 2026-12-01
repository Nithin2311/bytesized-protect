"""Summary statistics for sensor readings."""
import sys
from statistics import mean

from station.loader import load_readings


def summarize(readings):
    """Overall temperature summary for a list of readings."""
    temps = [r.temp_c for r in readings]
    return {
        "count": len(readings),
        "min_c": min(temps),
        "max_c": max(temps),
        "mean_c": round(mean(temps), 2),
    }


def format_summary(summary):
    return (
        f"{summary['count']} readings: "
        f"min {summary['min_c']} C, max {summary['max_c']} C, mean {summary['mean_c']} C"
    )


def main(argv=None):
    argv = sys.argv[1:] if argv is None else argv
    if len(argv) != 1:
        print("usage: python -m station.report <readings.csv>")
        return 2
    print(format_summary(summarize(load_readings(argv[0]))))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
