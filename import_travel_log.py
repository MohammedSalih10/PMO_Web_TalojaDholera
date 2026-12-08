"""One-time import of "Data Centers - Travel Log.xlsx" into the portal's expenses table.

  python import_travel_log.py                 # dry run: prints what would be imported
  python import_travel_log.py --apply         # writes to data/pmo.db (safe to re-run: existing ids are left untouched)

One expense per cost line (Flight / Per diem / Accommodation), status "pending".
  - project:    a leg touching Ahmedabad -> dholera, touching Mumbai -> taloja
  - discipline: the traveller's column in disciplinary_members.xlsx (exact name, else unique partial-name match)
  - merged cells: a merged flight fare is split evenly over the legs it covers; a merged per diem /
    accommodation amount is split evenly over the distinct people it covers (on each person's first row)
Needs openpyxl (import only; the portal itself does not).
"""
import argparse
import json
import os
import re
import sqlite3
import sys

import openpyxl

import server

ROOT = os.path.dirname(os.path.abspath(__file__))
DEFAULT_XLSX = os.path.join(ROOT, "Data Centers - Travel Log.xlsx")
CITY_FIX = {"banglore": "Bangalore"}
PROJECT_BY_CITY = {"ahmedabad": "dholera", "mumbai": "taloja"}
COLS = {"fare": 6, "perdiem": 7, "accom": 8}  # 1-based sheet columns F, G, H
KINDS = {"fare": ("Flight", "FLT"), "perdiem": ("Per diem", "PD"), "accom": ("Accommodation", "ACC")}


def city(v):
    v = str(v or "").strip()
    return CITY_FIX.get(v.lower(), v)


def tokens(name):
    return set(re.findall(r"[a-z0-9]+", name.lower()))


def discipline_of(name, roster):
    """(discipline id, how) for a traveller. roster = {discipline id: [member names]}."""
    entries = [(d, n) for d, names in roster.items() for n in names]
    exact = [d for d, n in entries if server._norm(n) == server._norm(name)]
    if exact:
        return exact[0], "exact"
    t = tokens(name)
    partial = {d for d, n in entries if t and (t <= tokens(n) or tokens(n) <= t)}
    if len(partial) == 1:
        return partial.pop(), "partial"
    return None, "ambiguous" if partial else "not in roster"


def split(total, n):
    """Even split into n amounts rounded to paise that add back up to total exactly."""
    each = round(total / n, 2)
    parts = [each] * (n - 1)
    return parts + [round(total - sum(parts), 2)]


def read_rows(path):
    ws = openpyxl.load_workbook(path, data_only=True).active
    merged = {}  # (col, row) -> (first row, last row) of its merged range
    for rng in ws.merged_cells.ranges:
        for r in range(rng.min_row, rng.max_row + 1):
            merged[(rng.min_col, r)] = (rng.min_row, rng.max_row)
    rows = []
    for r in range(2, ws.max_row + 1):
        sno, date, who = ws.cell(r, 1).value, ws.cell(r, 2).value, str(ws.cell(r, 3).value or "").strip()
        if not (isinstance(sno, int) and date and who):  # blank spacer rows and the totals row
            continue
        rows.append({"r": r, "sno": sno, "date": date.date().isoformat(), "who": who,
                     "from": city(ws.cell(r, 4).value), "to": city(ws.cell(r, 5).value)})
    return ws, merged, rows


def build(path, roster):
    ws, merged, rows = read_rows(path)
    by_row = {x["r"]: x for x in rows}
    entries, problems = [], []
    for kind, col in COLS.items():
        for x in rows:
            first, last = merged.get((col, x["r"]), (x["r"], x["r"]))
            if first != x["r"]:
                continue  # covered by the merged range's top-left cell, handled there
            total = ws.cell(first, col).value
            if not isinstance(total, (int, float)) or total == 0:
                continue
            covered = [by_row[r] for r in range(first, last + 1) if r in by_row]
            if kind == "fare":
                targets = covered
            else:  # one share per distinct person, placed on that person's first row in the range
                seen = {}
                for c in covered:
                    seen.setdefault(c["who"].lower(), c)
                targets = list(seen.values())
            for t, amount in zip(targets, split(total, len(targets))):
                entries.append((kind, t, amount))

    out = []
    for kind, x, amount in entries:
        if amount == 0:
            continue
        legs = {city(x["from"]).lower(), city(x["to"]).lower()}
        project = next((p for c, p in PROJECT_BY_CITY.items() if c in legs), None)
        disc, how = discipline_of(x["who"], roster)
        if project is None or disc is None:
            problems.append(f"row {x['r']} ({x['who']}, {x['from']} -> {x['to']}): project={project}, discipline: {how}")
            continue
        label, code = KINDS[kind]
        out.append({
            "id": f"TRV-{x['sno']:02d}-{code}", "project": project, "discipline": disc, "category": label,
            "description": f"{label}: {x['from']} → {x['to']}", "amount": amount, "date": x["date"],
            "submitted_by": x["who"], "status": "pending", "match": how,
        })
    return out, problems


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--xlsx", default=DEFAULT_XLSX)
    ap.add_argument("--db", default=server.data_refresh.DEFAULT_DB)
    ap.add_argument("--apply", action="store_true", help="write to the database (default: dry run)")
    args = ap.parse_args()

    with open(server.DISCIPLINES_FILE, encoding="utf-8") as fh:
        disciplines = json.load(fh)["disciplines"]
    server.load_roster(disciplines)
    roster = server._roster_cache["members"]
    entries, problems = build(args.xlsx, roster)

    people = {}
    for e in entries:
        people.setdefault((e["submitted_by"], e["discipline"], e["match"]), 0)
        people[(e["submitted_by"], e["discipline"], e["match"])] += e["amount"]
    print("Traveller -> discipline (match type), total:")
    for (who, disc, how), amt in sorted(people.items()):
        print(f"  {who:22} {disc:13} {how:8} {amt:>10,.2f}")
    per_project = {}
    for e in entries:
        per_project[e["project"]] = per_project.get(e["project"], 0) + e["amount"]
    print(f"{len(entries)} entries; totals by project: { {k: round(v, 2) for k, v in per_project.items()} }; "
          f"grand total {sum(e['amount'] for e in entries):,.2f}")
    for p in problems:
        print("SKIPPED", p)
    if not args.apply:
        print("Dry run: nothing written. Re-run with --apply.")
        return
    if problems:
        sys.exit("Not applying: fix the skipped rows above first.")

    server.init_db(args.db)
    con = sqlite3.connect(args.db, timeout=10)
    cur = con.executemany(
        "INSERT OR IGNORE INTO expenses (id, project, discipline, description, category, amount, date, submitted_by, status)"
        " VALUES (:id, :project, :discipline, :description, :category, :amount, :date, :submitted_by, :status)", entries)
    con.commit()
    print(f"Inserted {cur.rowcount} new expense(s); {len(entries) - cur.rowcount} already present and left untouched.")
    con.close()


if __name__ == "__main__":
    main()
