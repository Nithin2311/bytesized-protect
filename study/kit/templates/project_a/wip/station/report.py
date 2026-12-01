"""Summary statistics for sensor readings."""
import sys
from collections import defaultdict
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


def by_sensor(readings):
    """Summary per sensor, e.g. {"roof-north": {...}, "courtyard": {...}}."""
    groups = defaultdict(list)
    for r in readings:
        groups[r.sensor].append(r)
    return {sensor: summarize(rs) for sensor, rs in sorted(groups.items())}


def daily_trend(readings):
    """Mean temperature per day, oldest first.

    WIP - works for the mean, still need:
      * the afternoon peak (hottest reading after 12:00) per day
      * decide what to do with days that have fewer than 3 readings
    """
    days = defaultdict(list)
    for r in readings:
        days[r.timestamp.date()].append(r.temp_c)
    trend = []
    for day, temps in sorted(days.items()):
        trend.append({"day": day.isoformat(), "mean_c": round(mean(temps), 2)})
        # TODO afternoon peak goes here
    return trend


def format_summary(summary):
    return (
        f"{summary['count']} readings: "
        f"min {summary['min_c']} C, max {summary['max_c']} C, mean {summary['mean_c']} C"
    )


def main(argv=None):
    argv = sys.argv[1:] if argv is None else argv
    per_sensor = "--by-sensor" in argv
    argv = [a for a in argv if a != "--by-sensor"]
    if len(argv) != 1:
        print("usage: python -m station.report [--by-sensor] <readings.csv>")
        return 2
    readings = load_readings(argv[0])
    print(format_summary(summarize(readings)))
    if per_sensor:
        for sensor, summary in by_sensor(readings).items():
            print(f"  {sensor}: {format_summary(summary)}")
    # TODO --trend flag once daily_trend is finished
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
