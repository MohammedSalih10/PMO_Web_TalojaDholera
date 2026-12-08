"""Keep a local SQLite DB in sync with the per-project, per-discipline Excel workbooks in sources.json.

sources.json maps project id (see project.json) -> discipline (coordination, hh, ...) -> data kind
(currently: timesheet) -> Excel source. Per source, no authentication is needed:
  link  - anonymous SharePoint share link, fetched with download=1
  file  - a local .xlsx, e.g. the OneDrive-synced copy or a Power Automate export
  auto  - try `file` (if set and present) first, then `link`

Standard library only. Usage:
  python data_refresh.py                 # loop every 5 s, source=auto
  python data_refresh.py --once          # single pass over all sources
  python data_refresh.py --source link --interval 5
"""
import argparse
import datetime as dt
import hashlib
import http.cookiejar
import json
import logging
import os
import re
import shutil
import sqlite3
import tempfile
import time
import urllib.request
import xml.etree.ElementTree as ET
import zipfile

HERE = os.path.dirname(os.path.abspath(__file__))
DEFAULT_DB = os.path.join(HERE, "data", "pmo.db")
DEFAULT_SOURCES = os.path.join(HERE, "sources.json")

NS = {"m": "http://schemas.openxmlformats.org/spreadsheetml/2006/main"}
REL_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
PKG_REL_NS = "http://schemas.openxmlformats.org/package/2006/relationships"
EXCEL_EPOCH = dt.date(1899, 12, 30)

log = logging.getLogger("data_refresh")


# ---------- acquisition ----------

def fetch_link(url, timeout=30):
    sep = "&" if "?" in url else "?"
    req = urllib.request.Request(url + sep + "download=1", headers={"User-Agent": "Mozilla/5.0"})
    # SharePoint sets a cookie on the first redirect; without a jar it bounces to the MS login page.
    opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))
    with opener.open(req, timeout=timeout) as resp:
        data = resp.read()
    if data[:2] != b"PK":  # xlsx is a zip; anything else is an HTML login/error page
        raise RuntimeError("link did not return an xlsx (link expired or sharing restricted?)")
    return data


def read_file(path):
    # Copy first so an Excel/OneDrive lock or half-written sync doesn't break the read.
    with tempfile.TemporaryDirectory() as tmp:
        dst = os.path.join(tmp, "copy.xlsx")
        shutil.copyfile(path, dst)
        with open(dst, "rb") as fh:
            data = fh.read()
    if data[:2] != b"PK":
        raise RuntimeError("local file is not a valid xlsx yet")
    return data


def acquire(source, file_path, link):
    if source in ("file", "auto") and file_path and os.path.isfile(file_path):
        try:
            return read_file(file_path), "file"
        except Exception as exc:
            if source == "file":
                raise
            log.warning("file source failed (%s); falling back to link", exc)
    if source == "file":
        raise FileNotFoundError(f"no local file at {file_path!r}")
    if not link:
        raise RuntimeError("no link configured and no local file available")
    return fetch_link(link), "link"


# ---------- parsing ----------

def _col_index(ref):
    letters = re.match(r"[A-Z]+", ref).group()
    n = 0
    for ch in letters:
        n = n * 26 + ord(ch) - 64
    return n


def parse_workbook(data):
    """Return {"rows": [(sheet, sno, resource, work_date ISO, hours, excel_row)], "dates": [every date column in
    the headers], "resources": [every name ever listed in a "Resource" column, even rows with no hours entered]}.
    "dates" includes days with no hours entered yet, so the UI can navigate the whole range the workbook covers."""
    import io
    z = zipfile.ZipFile(io.BytesIO(data))
    strings = []
    if "xl/sharedStrings.xml" in z.namelist():
        root = ET.fromstring(z.read("xl/sharedStrings.xml"))
        strings = ["".join(t.text or "" for t in si.iter(f"{{{NS['m']}}}t")) for si in root.findall("m:si", NS)]

    wb = ET.fromstring(z.read("xl/workbook.xml"))
    rels = ET.fromstring(z.read("xl/_rels/workbook.xml.rels"))
    targets = {r.get("Id"): r.get("Target") for r in rels.findall(f"{{{PKG_REL_NS}}}Relationship")}

    rows, dates, resources = [], set(), set()
    for sh in wb.find("m:sheets", NS):
        name = sh.get("name")
        target = targets[sh.get(f"{{{REL_NS}}}id")].lstrip("/")
        path = target if target.startswith("xl/") else "xl/" + target
        sheet_rows, sheet_dates, sheet_resources = _parse_sheet(z.read(path), name, strings)
        rows.extend(sheet_rows)
        dates.update(sheet_dates)
        resources.update(sheet_resources)
    return {"rows": rows, "dates": sorted(dates), "resources": sorted(resources)}


def _sheet_grid(xml_bytes, strings):
    grid = {}  # row -> {col: value}
    for row in ET.fromstring(xml_bytes).iter(f"{{{NS['m']}}}row"):
        r = int(row.get("r"))
        for c in row.findall("m:c", NS):
            v = c.find("m:v", NS)
            if v is None or v.text is None:
                continue
            val = strings[int(v.text)] if c.get("t") == "s" else v.text
            grid.setdefault(r, {})[_col_index(c.get("r"))] = val
    return grid


def parse_roster(path, match_label):
    """Read a members workbook (first sheet): a header row of discipline names, member names listed below each.
    `match_label(text)` returns a discipline id or None. Returns ({discipline id: [names]}, [unrecognised headers])."""
    import io
    with open(path, "rb") as fh:
        z = zipfile.ZipFile(io.BytesIO(fh.read()))
    strings = []
    if "xl/sharedStrings.xml" in z.namelist():
        root = ET.fromstring(z.read("xl/sharedStrings.xml"))
        strings = ["".join(t.text or "" for t in si.iter(f"{{{NS['m']}}}t")) for si in root.findall("m:si", NS)]
    wb = ET.fromstring(z.read("xl/workbook.xml"))
    rels = ET.fromstring(z.read("xl/_rels/workbook.xml.rels"))
    targets = {r.get("Id"): r.get("Target") for r in rels.findall(f"{{{PKG_REL_NS}}}Relationship")}
    first = wb.find("m:sheets", NS)[0]
    target = targets[first.get(f"{{{REL_NS}}}id")].lstrip("/")
    grid = _sheet_grid(z.read(target if target.startswith("xl/") else "xl/" + target), strings)

    header_row = next((r for r in sorted(grid) if sum(match_label(str(v)) is not None for v in grid[r].values()) >= 2), None)
    if header_row is None:
        return {}, []
    cols, unknown = {}, []
    for c, v in grid[header_row].items():
        disc = match_label(str(v))
        if disc:
            cols[c] = disc
        elif not re.fullmatch(r"s\.?\s*no\.?", str(v).strip(), re.I):
            unknown.append(str(v).strip())
    roster = {disc: [] for disc in cols.values()}
    for r in sorted(grid):
        if r > header_row:
            for c, disc in cols.items():
                name = str(grid[r].get(c, "")).strip()
                if name:
                    roster[disc].append(name)
    return roster, unknown


def _parse_sheet(xml_bytes, sheet_name, strings):
    grid = _sheet_grid(xml_bytes, strings)

    # Header row varies between sheets (row 1 or 2): find the one with "Resource".
    header_row = next(
        (r for r in sorted(grid) if any(str(v).strip().lower() == "resource" for v in grid[r].values())), None
    )
    if header_row is None:
        log.warning("sheet %r: no 'Resource' header, skipped", sheet_name)
        return [], []
    header = grid[header_row]
    res_col = next(c for c, v in header.items() if str(v).strip().lower() == "resource")
    sno_col = next((c for c, v in header.items() if str(v).strip().lower() == "s no"), None)
    date_cols = {}
    for c, v in header.items():
        try:
            date_cols[c] = (EXCEL_EPOCH + dt.timedelta(days=int(float(v)))).isoformat()
        except ValueError:
            pass  # "S No", "Resource", "Total Hours"

    rows, resources = [], set()
    for r in sorted(grid):
        if r <= header_row:
            continue
        cells = grid[r]
        resource = str(cells.get(res_col, "")).strip()
        if not resource or resource.lower() == "total":  # totals row etc. (some sheets label it "Total")
            continue
        resources.add(resource)  # listed in the roster even if every date cell below is blank
        sno = cells.get(sno_col) if sno_col else None
        for c, day in date_cols.items():
            raw = cells.get(c)
            if raw in (None, ""):
                continue
            try:
                hours = float(raw)
            except ValueError:
                continue
            rows.append((sheet_name, int(float(sno)) if sno else None, resource, day, hours, r))
    return rows, sorted(date_cols.values()), resources



# ---------- database ----------

SCHEMA = """
CREATE TABLE IF NOT EXISTS timesheet (
    project    TEXT NOT NULL,
    discipline TEXT NOT NULL,
    sheet      TEXT NOT NULL,
    sno        INTEGER,
    resource   TEXT NOT NULL,
    work_date  TEXT NOT NULL,
    hours      REAL NOT NULL,
    row_no     INTEGER,  -- row position in the Excel sheet; keeps the UI in workbook order
    PRIMARY KEY (project, discipline, sheet, resource, work_date)
);
CREATE TABLE IF NOT EXISTS sheet_dates (  -- every date column in the workbook headers, with or without hours
    project    TEXT NOT NULL,
    discipline TEXT NOT NULL,
    work_date  TEXT NOT NULL,
    PRIMARY KEY (project, discipline, work_date)
);
CREATE TABLE IF NOT EXISTS sheet_resources (  -- every name listed in a "Resource" column, with or without hours
    project    TEXT NOT NULL,
    discipline TEXT NOT NULL,
    resource   TEXT NOT NULL,
    PRIMARY KEY (project, discipline, resource)
);
CREATE TABLE IF NOT EXISTS sync_meta (
    source_key   TEXT PRIMARY KEY,  -- "<project>:<discipline>:<kind>"
    project      TEXT NOT NULL,
    content_hash TEXT,
    synced_at    TEXT,
    source       TEXT,
    row_count    INTEGER
);
"""


def _migrate(con):
    """timesheet/sync_meta are derived from Excel; an old-layout table is dropped and refilled by the next sync."""
    ts_cols = [r[1] for r in con.execute("PRAGMA table_info(timesheet)")]
    meta_cols = [r[1] for r in con.execute("PRAGMA table_info(sync_meta)")]
    if (ts_cols and "project" not in ts_cols) or (meta_cols and "project" not in meta_cols):
        # Pre multi-project layout: drop all derived tables; the next sync refills them per project.
        con.executescript("DROP TABLE IF EXISTS timesheet; DROP TABLE IF EXISTS sheet_dates; DROP TABLE IF EXISTS sync_meta;")
    elif (ts_cols and ("discipline" not in ts_cols or "row_no" not in ts_cols)) or (meta_cols and "source_key" not in meta_cols):
        con.executescript("DROP TABLE IF EXISTS timesheet; DROP TABLE IF EXISTS sync_meta;")
    elif ts_cols and not con.execute("SELECT 1 FROM sqlite_master WHERE name = 'sheet_dates'").fetchone():
        con.execute("DROP TABLE IF EXISTS sync_meta")  # forget the file hash so the next sync fills sheet_dates
    elif ts_cols and not con.execute("SELECT 1 FROM sqlite_master WHERE name = 'sheet_resources'").fetchone():
        con.execute("DROP TABLE IF EXISTS sync_meta")  # forget the file hash so the next sync fills sheet_resources


def open_db(path):
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    con = sqlite3.connect(path)
    _migrate(con)
    con.executescript(SCHEMA)
    return con


# ---------- data kinds ----------
# Each kind = (parser: xlsx bytes -> parsed, store: (con, project, discipline, parsed) -> stored row count).
# To support a new tab's data (expenses, tasks, ...), add a parser + store here and list the kind in sources.json.

def store_timesheet(con, project, discipline, parsed):
    """Replace this project+discipline's snapshot; returns the number of hour entries stored."""
    con.execute("DELETE FROM timesheet WHERE project = ? AND discipline = ?", (project, discipline))
    con.execute("DELETE FROM sheet_dates WHERE project = ? AND discipline = ?", (project, discipline))
    con.execute("DELETE FROM sheet_resources WHERE project = ? AND discipline = ?", (project, discipline))
    con.executemany(
        "INSERT OR REPLACE INTO timesheet VALUES (?,?,?,?,?,?,?,?)", [(project, discipline, *r) for r in parsed["rows"]]
    )
    con.executemany("INSERT OR IGNORE INTO sheet_dates VALUES (?,?,?)", [(project, discipline, d) for d in parsed["dates"]])
    con.executemany(
        "INSERT OR IGNORE INTO sheet_resources VALUES (?,?,?)", [(project, discipline, r) for r in parsed["resources"]]
    )
    return len(parsed["rows"])


KINDS = {"timesheet": (parse_workbook, store_timesheet)}


# ---------- sources + sync loop ----------

def load_sources(path=DEFAULT_SOURCES):
    with open(path, encoding="utf-8") as fh:
        cfg = json.load(fh)
    out = []
    for project, disciplines in cfg.items():
        if project.startswith("_") or not isinstance(disciplines, dict):
            continue
        for discipline, kinds in disciplines.items():
            if discipline.startswith("_") or not isinstance(kinds, dict):
                continue
            for kind, spec in kinds.items():
                if kind not in KINDS:
                    log.warning("%s/%s: unknown data kind %r skipped", project, discipline, kind)
                    continue
                if not spec.get("link") and not spec.get("file"):
                    continue  # placeholder entry, no source configured yet
                out.append({
                    "project": project, "discipline": discipline, "kind": kind,
                    "link": spec.get("link", ""), "file": spec.get("file", ""),
                })
    return out


def source_key(src):
    return f"{src['project']}:{src['discipline']}:{src['kind']}"


def sync_source(con, src, mode):
    key = source_key(src)
    data, used = acquire(mode, src["file"], src["link"])
    digest = hashlib.sha256(data).hexdigest()
    row = con.execute("SELECT content_hash FROM sync_meta WHERE source_key = ?", (key,)).fetchone()
    if row and row[0] == digest:
        return False, used, 0
    parse, store = KINDS[src["kind"]]
    parsed = parse(data)
    with con:  # one transaction: new snapshot replaces the old one atomically
        n = store(con, src["project"], src["discipline"], parsed)
        con.execute(
            "INSERT OR REPLACE INTO sync_meta (source_key, project, content_hash, synced_at, source, row_count)"
            " VALUES (?,?,?,?,?,?)",
            (key, src["project"], digest, dt.datetime.now().isoformat(timespec="seconds"), used, n),
        )
    return True, used, n


def run_pass(con, sources_path, mode, interval, state, is_active=None):
    """Sync every configured source once. `state` holds per-source backoff. `is_active(project_id)`,
    if given, skips sources for projects nobody is currently viewing (saves the request entirely rather
    than just not storing the result, so an idle project can't contribute to rate limiting). Returns
    number of failures."""
    try:
        sources = load_sources(sources_path)
    except Exception as exc:
        log.error("cannot read %s: %s", sources_path, exc)
        return 1
    now = time.monotonic()
    failed = 0
    for src in sources:
        if is_active is not None and not is_active(src["project"]):
            continue
        key = source_key(src)
        fails, due = state.get(key, (0, 0.0))
        if now < due:
            continue
        try:
            changed, used, n = sync_source(con, src, mode)
            state[key] = (0, 0.0)
            if changed:
                log.info("%s updated from %s (%d entries)", key, used, n)
        except Exception as exc:
            fails += 1
            failed += 1
            # Back off per source (max 60 s) so one broken link doesn't hammer SharePoint or block the others.
            state[key] = (fails, now + min(interval * (2 ** min(fails, 4)), 60))
            log.error("%s sync failed (%d in a row): %s", key, fails, exc)
    return failed


def sync_loop(db_path=DEFAULT_DB, sources_path=DEFAULT_SOURCES, mode="auto", interval=5.0, is_active=None):
    con = open_db(db_path)
    state = {}
    while True:
        run_pass(con, sources_path, mode, interval, state, is_active)
        time.sleep(interval)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--source", choices=["auto", "link", "file"], default="auto")
    ap.add_argument("--sources", default=DEFAULT_SOURCES, help="path to sources.json")
    ap.add_argument("--db", default=DEFAULT_DB)
    ap.add_argument("--interval", type=float, default=5.0, help="seconds between checks")
    ap.add_argument("--once", action="store_true")
    args = ap.parse_args()

    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    if args.once:
        con = open_db(args.db)
        raise SystemExit(1 if run_pass(con, args.sources, args.source, args.interval, {}) else 0)
    sync_loop(args.db, args.sources, args.source, args.interval)


if __name__ == "__main__":
    main()