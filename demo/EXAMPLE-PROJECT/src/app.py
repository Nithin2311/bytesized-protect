import csv
import os


def load_processed(path="data/processed/summary.csv"):
    with open(path, newline="") as f:
        return list(csv.DictReader(f))


def main():
    rows = load_processed()
    print(f"{len(rows)} groups")
    for r in rows:
        print(r["group"], r["mean_score"])
    key = os.environ.get("API_KEY")
    print("api key set" if key else "no api key")


if __name__ == "__main__":
    main()
