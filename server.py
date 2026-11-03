"""PMO web platform server: JSON API + built frontend + background Excel sync.

  python server.py                     # http://localhost:8000, sync every 5 s (source=auto)
  python server.py --port 8080 --no-sync

Excel sources per discipline are configured in sources.json.
Standard library only. Frontend must be built first (cd frontend; npm run build),
or run the Vite dev server (npm run dev) which proxies /api to this server.
"""
import argparse
import datetime as dt
import json
import logging
import math
import mimetypes
import os
import re
import sqlite3
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

import data_refresh

ROOT = os.path.dirname(os.path.abspath(__file__))
DIST = os.path.join(ROOT, "frontend", "dist")
DISCIPLINES_FILE = os.path.join(ROOT, "disciplines.json")
PROJECT_FILE = os.path.join(ROOT, "project.json")
ROSTER_FILE = os.path.join(ROOT, "disciplinary_members.xlsx")

log = logging.getLogger("server")

EXTRA_SCHEMA = """
CREATE TABLE IF NOT EXISTS tasks (
    id TEXT PRIMARY KEY, discipline TEXT NOT NULL, title TEXT NOT NULL, assignee TEXT,
    status TEXT NOT NULL, priority TEXT NOT NULL, due TEXT, progress INTEGER NOT NULL DEFAULT 0,
    project TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS expenses (
    id TEXT PRIMARY KEY, discipline TEXT NOT NULL, description TEXT NOT NULL, category TEXT,
    amount REAL NOT NULL, date TEXT, submitted_by TEXT, status TEXT NOT NULL,
    project TEXT NOT NULL DEFAULT ''
);
"""

DB_VERSION = 2  # 2 = placeholder tasks/expenses/project rows removed

# Portal-editable records (POST/PUT/DELETE /api/<kind>): id prefix + the columns a client may set.
ITEM_SPECS = {
    "expenses": {"prefix": "EXP", "cols": ("discipline", "description", "category", "amount", "date", "submitted_by", "status")},
    "tasks": {"prefix": "TSK", "cols": ("discipline", "title", "assignee", "status", "priority", "due", "progress")},
}
EXPENSE_STATUSES = ("pending", "approved", "rejected")
TASK_STATUSES = ("active", "review", "done", "blocked")
PRIORITIES = ("high", "medium", "low")
MAX_BODY = 64 * 1024


def init_db(path):
    con = data_refresh.open_db(path)  # timesheet + sync_meta
    con.execute("PRAGMA journal_mode=WAL")  # API reads while the sync thread writes
    if con.execute("PRAGMA user_version").fetchone()[0] < DB_VERSION:
        # One-time cleanup of the placeholder data earlier versions seeded from the Figma design.
        con.executescript("DROP TABLE IF EXISTS tasks; DROP TABLE IF EXISTS expenses; DROP TABLE IF EXISTS project;")
        con.execute(f"PRAGMA user_version = {DB_VERSION}")
    con.executescript(EXTRA_SCHEMA)  # tasks/expenses are entered in the portal (or imported), not synced
    for table in ("tasks", "expenses"):  # tables created before records were per-project
        if "project" not in [r[1] for r in con.execute(f"PRAGMA table_info({table})")]:
            con.execute(f"ALTER TABLE {table} ADD COLUMN project TEXT NOT NULL DEFAULT ''")
    con.commit()
    con.close()


# ---------- portal edits (tasks / expenses) ----------

def _text(body, key, required=False, limit=200):
    v = body.get(key)
    v = "" if v is None else v
    if not isinstance(v, str):
        raise ValueError(f"{key} must be text")
    v = v.strip()
    if required and not v:
        raise ValueError(f"{key} is required")
    if len(v) > limit:
        raise ValueError(f"{key} is too long")
    return v


def _date(body, key):
    v = _text(body, key, limit=10)
    if v:
        try:
            if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", v):
                raise ValueError
            dt.date.fromisoformat(v)
        except ValueError:
            raise ValueError(f"{key} must be a date (YYYY-MM-DD)") from None
    return v


def _choice(body, key, allowed, default):
    v = body.get(key) or default
    if v not in allowed:
        raise ValueError(f"{key} must be one of: {', '.join(allowed)}")
    return v


def _clean(kind, body, discipline_ids):
    """Validated column values for a task/expense, keyed by column."""
    disc = _text(body, "discipline", required=True, limit=40)
    if disc not in discipline_ids:
        raise ValueError("unknown discipline")
    if kind == "expenses":
        amount = body.get("amount")
        if isinstance(amount, bool) or not isinstance(amount, (int, float)) or not math.isfinite(amount) or amount < 0:
            raise ValueError("amount must be a number >= 0")
        return {
            "discipline": disc, "description": _text(body, "description", required=True), "category": _text(body, "category", limit=60),
            "amount": round(float(amount), 2), "date": _date(body, "date"), "submitted_by": _text(body, "submitted_by", limit=100),
            "status": _choice(body, "status", EXPENSE_STATUSES, "pending"),
        }
    progress = body.get("progress", 0)
    if isinstance(progress, bool) or not isinstance(progress, (int, float)) or progress != int(progress) or not 0 <= progress <= 100:
        raise ValueError("progress must be a whole number from 0 to 100")
    return {
        "discipline": disc, "title": _text(body, "title", required=True), "assignee": _text(body, "assignee", limit=100),
        "status": _choice(body, "status", TASK_STATUSES, "active"), "priority": _choice(body, "priority", PRIORITIES, "medium"),
        "due": _date(body, "due"), "progress": int(progress),
    }


def _next_id(con, table, prefix):
    nums = [int(m.group(1)) for (i,) in con.execute(f"SELECT id FROM {table}") if (m := re.fullmatch(rf"{prefix}-(\d+)", i))]
    return f"{prefix}-{max(nums, default=0) + 1:03d}"


def write_item(db_path, method, kind, item_id, body):
    """Create (POST), update (PUT) or delete (DELETE) one task/expense; returns the stored row (or {"deleted": id}).
    Raises ValueError for bad input and LookupError for an unknown id."""
    spec = ITEM_SPECS[kind]
    with open(DISCIPLINES_FILE, encoding="utf-8") as fh:
        discipline_ids = {d["id"] for d in json.load(fh)["disciplines"]}
    project = None
    if method == "POST":
        project = body.get("project")
        if project not in {p["id"] for p in load_projects()[0]}:
            raise ValueError("unknown project")
    con = sqlite3.connect(db_path, timeout=10, isolation_level=None)
    con.row_factory = sqlite3.Row
    try:
        con.execute("BEGIN IMMEDIATE")  # id allocation + insert must not interleave with another request
        try:
            if method == "DELETE":
                if con.execute(f"DELETE FROM {kind} WHERE id = ?", (item_id,)).rowcount == 0:
                    raise LookupError(item_id)
                result = {"deleted": item_id}
            elif method == "PUT":
                row = con.execute(f"SELECT * FROM {kind} WHERE id = ?", (item_id,)).fetchone()
                if row is None:
                    raise LookupError(item_id)
                vals = _clean(kind, {**dict(row), **body}, discipline_ids)
                con.execute(f"UPDATE {kind} SET {', '.join(c + ' = ?' for c in spec['cols'])} WHERE id = ?",
                            [vals[c] for c in spec["cols"]] + [item_id])
                result = {"id": item_id, "project": row["project"], **vals}
            else:
                vals = _clean(kind, body, discipline_ids)
                item_id = _next_id(con, kind, spec["prefix"])
                con.execute(f"INSERT INTO {kind} (id, project, {', '.join(spec['cols'])}) VALUES (?, ?, {', '.join('?' * len(spec['cols']))})",
                            [item_id, project] + [vals[c] for c in spec["cols"]])
                result = {"id": item_id, "project": project, **vals}
            con.execute("COMMIT")
            return result
        except BaseException:
            con.execute("ROLLBACK")
            raise
    finally:
        con.close()


def week_span(iso):
    """(start, end) ISO dates of the week containing `iso`: Mon-Sun, cut at month boundaries.
    e.g. 2026-09-01 -> (09-01, 09-06); 2026-09-29 -> (09-28, 09-30); 2026-10-02 -> (10-01, 10-04)."""
    d = dt.date.fromisoformat(iso)
    mon = d - dt.timedelta(days=d.weekday())
    month_start = d.replace(day=1)
    month_end = (month_start + dt.timedelta(days=32)).replace(day=1) - dt.timedelta(days=1)
    return max(mon, month_start).isoformat(), min(mon + dt.timedelta(days=6), month_end).isoformat()


def _norm(text):
    return re.sub(r"[^a-z0-9]", "", text.lower())


_roster_cache = {"mtime": None, "map": {}, "members": {}}


def load_roster(disciplines):
    """{normalised member name: discipline id} from disciplinary_members.xlsx; cached until the file changes.
    Headers match a discipline's id, label, abbr or any extra spelling in its "names" list (disciplines.json)."""
    try:
        mtime = os.path.getmtime(ROSTER_FILE)
    except OSError:
        return {}
    if _roster_cache["mtime"] == mtime:
        return _roster_cache["map"]
    labels = {}
    for d in disciplines:
        for v in [d["id"], d["label"], d["abbr"], *d.get("names", [])]:
            labels[_norm(v)] = d["id"]
    try:
        roster, unknown = data_refresh.parse_roster(ROSTER_FILE, lambda t: labels.get(_norm(t)))
    except Exception as exc:  # half-written / locked file: keep the last good roster
        log.warning("cannot read %s: %s", ROSTER_FILE, exc)
        return _roster_cache["map"]
    if unknown:
        log.warning("%s: discipline column(s) not in disciplines.json, ignored: %s", ROSTER_FILE, unknown)
    mapping = {}
    for disc, names in roster.items():
        for n in names:
            if mapping.setdefault(_norm(n), disc) != disc:
                log.warning("%s: %r is listed under more than one discipline; using the first", ROSTER_FILE, n)
    _roster_cache.update(mtime=mtime, map=mapping, members=roster)
    return mapping


def project_hours(con, project, roster):
    """Total hours logged to date per discipline (people placed by the roster), across every week of the project."""
    out = {}
    for r in con.execute(
        "SELECT discipline, resource, SUM(hours) h FROM timesheet WHERE project = ? GROUP BY discipline, resource", (project,)
    ):
        disc = roster.get(_norm(r["resource"]), r["discipline"])  # not in the roster: stay with the source's discipline
        out[disc] = out.get(disc, 0) + r["h"]
    return out


def load_projects():
    """(projects, selected-by-default id) from project.json; re-read on every request."""
    with open(PROJECT_FILE, encoding="utf-8") as fh:
        cfg = json.load(fh)
    projects = [{k: p.get(k) for k in ("id", "name", "code", "phase", "budget")} for p in cfg["projects"]]
    default = cfg.get("default") if any(p["id"] == cfg.get("default") for p in projects) else projects[0]["id"]
    return projects, default


def team_members(con, project, roster, disciplines):
    """{discipline id: [{name, hours}]}: roster members whose name is listed in this project's timesheet
    "Resource" column (even a row with no hours entered yet), in workbook order, then anyone else with hours
    placed in that discipline. A roster name never listed in this project's timesheet at all (not even an
    empty row) is left out of that project's team."""
    hours = {}  # (discipline, normalised name) -> [name as in the timesheet, hours]
    for r in con.execute(
        "SELECT discipline, resource, SUM(hours) h FROM timesheet WHERE project = ? GROUP BY discipline, resource", (project,)
    ):
        k = (roster.get(_norm(r["resource"]), r["discipline"]), _norm(r["resource"]))
        entry = hours.setdefault(k, [r["resource"], 0])
        entry[1] += r["h"]
    present = set()  # (discipline, normalised name) listed in the Resource column, with or without hours
    for r in con.execute("SELECT discipline, resource FROM sheet_resources WHERE project = ?", (project,)):
        present.add((roster.get(_norm(r["resource"]), r["discipline"]), _norm(r["resource"])))
    out = {d["id"]: [] for d in disciplines}
    seen = set()
    for disc, names in _roster_cache["members"].items():
        for n in names:
            k = (disc, _norm(n))
            if k in seen or roster.get(k[1]) != disc:  # a name listed under two disciplines belongs to the first
                continue
            seen.add(k)
            if k in present:  # not in this project's timesheet at all: not on this project's team
                out.setdefault(disc, []).append({"name": n, "hours": hours.get(k, [n, 0])[1]})
    for k, (name, h) in hours.items():
        if k not in seen:
            out.setdefault(k[0], []).append({"name": name, "hours": h})
    return out


def build_payload(db_path, project_id=None, week=None):
    con = sqlite3.connect(db_path)
    con.row_factory = sqlite3.Row
    try:
        with open(DISCIPLINES_FILE, encoding="utf-8") as fh:
            cfg = json.load(fh)
        disciplines = list(cfg["disciplines"])
        roster = load_roster(disciplines)
        projects, default = load_projects()
        project = next((p for p in projects if p["id"] == project_id), None) or next(p for p in projects if p["id"] == default)
        pid = project["id"]

        # Every date the workbook covers (header columns), not just days that already have hours.
        dates = [
            r[0]
            for r in con.execute(
                "SELECT work_date FROM timesheet WHERE project = ?"
                " UNION SELECT work_date FROM sheet_dates WHERE project = ? ORDER BY work_date",
                (pid, pid),
            )
        ]
        weeks = sorted({week_span(d)[0] for d in dates})  # start date of every week the workbook covers
        try:
            week = week_span(week)[0] if week else None
        except ValueError:
            week = None
        # Any week inside the workbook's range is valid (even one with no hours); otherwise open on the
        # latest week that has hours logged (or the last week if none do).
        if not weeks or week is None or not (weeks[0] <= week <= weeks[-1]):
            row = con.execute("SELECT MAX(work_date) FROM timesheet WHERE project = ?", (pid,)).fetchone()
            week = week_span(row[0])[0] if row and row[0] else (weeks[-1] if weeks else None)

        rows = []
        if week:
            end = week_span(week)[1]
            by_person = {}
            order = {}  # (discipline, resource) -> (work_date, sort key) of its latest entry in the week
            for r in con.execute(
                "SELECT discipline, resource, work_date, SUM(hours) h, MIN(sno) sno, MIN(row_no) row_no FROM timesheet"
                " WHERE project = ? AND work_date BETWEEN ? AND ? GROUP BY discipline, resource, work_date",
                (pid, week, end),
            ):
                key = (roster.get(_norm(r["resource"]), r["discipline"]), r["resource"])
                days = by_person.setdefault(key, {})
                days[r["work_date"]] = days.get(r["work_date"], 0) + r["h"]
                # Excel "S No" is consistent across month sheets; row position is the fallback when it is blank.
                pos = (r["work_date"], (r["sno"] is None, r["sno"] or 0, r["row_no"] or 0))
                if key not in order or pos > order[key]:
                    order[key] = pos  # a week can span two month sheets; use the later sheet's position
            # Workbook order: by discipline, then as listed in Excel (not alphabetical).
            rows = [
                {"name": n, "discipline": disc, "days": d, "total": sum(d.values())}
                for (disc, n), d in sorted(by_person.items(), key=lambda kv: (kv[0][0], order[kv[0]][1], kv[0][1]))
            ]

        sync = con.execute(
            "SELECT synced_at, source, row_count FROM sync_meta WHERE project = ? ORDER BY synced_at DESC LIMIT 1", (pid,)
        ).fetchone()
        return {
            "project": project,
            "projects": [{"id": p["id"], "name": p["name"], "code": p["code"]} for p in projects],
            "disciplines": disciplines,
            "tasks": [dict(r) for r in con.execute("SELECT * FROM tasks WHERE project = ? ORDER BY id", (pid,))],
            "expenses": [dict(r) for r in con.execute("SELECT * FROM expenses WHERE project = ? ORDER BY date, id", (pid,))],
            "timesheet": {"week": week, "weeks": weeks, "rows": rows},
            "project_hours": project_hours(con, pid, roster),
            "members": team_members(con, pid, roster, disciplines),
            "sync": dict(sync) if sync else None,
        }
    finally:
        con.close()


ACTIVE_WINDOW = 15.0  # seconds; > 2x the frontend's 5 s poll interval so a project stays "active" between polls
_active_lock = threading.Lock()
_last_seen = {}  # project id -> time.monotonic() of its last /api/bootstrap request


def _touch_active(project_id):
    with _active_lock:
        _last_seen[project_id] = time.monotonic()


def _is_active(project_id):
    with _active_lock:
        seen = _last_seen.get(project_id)
    return seen is not None and time.monotonic() - seen < ACTIVE_WINDOW


def start_sync_thread(db_path, sources_path, mode, interval):
    threading.Thread(
        target=data_refresh.sync_loop, args=(db_path, sources_path, mode, interval),
        kwargs={"is_active": _is_active}, name="excel-sync", daemon=True,
    ).start()


def make_handler(db_path):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, fmt, *a):  # quieter than default
            log.debug(fmt, *a)

        def _send(self, code, body, ctype):
            self.send_response(code)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store" if ctype.startswith("application/json") else "no-cache")
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            url = urlparse(self.path)
            if url.path == "/api/bootstrap":
                try:
                    qs = parse_qs(url.query)
                    project = qs.get("project", [None])[0]
                    week = qs.get("week", [None])[0]
                    payload = build_payload(db_path, project, week)
                    _touch_active(payload["project"]["id"])
                    body = json.dumps(payload).encode()
                    self._send(200, body, "application/json")
                except Exception as exc:
                    log.exception("api error")
                    self._send(500, json.dumps({"error": str(exc)}).encode(), "application/json")
                return
            if url.path.startswith("/api/"):
                self._send(404, b'{"error":"not found"}', "application/json")
                return
            self._static(url.path)

        def _json(self, code, obj):
            self._send(code, json.dumps(obj).encode(), "application/json")

        def _write(self, method):
            m = re.fullmatch(r"/api/(expenses|tasks)(?:/([A-Za-z0-9_-]{1,40}))?", urlparse(self.path).path)
            if not m or (method == "POST") == (m.group(2) is not None):
                self._json(404, {"error": "not found"})
                return
            body = {}
            if method != "DELETE":
                # JSON only: a cross-site form post can't send this content type without a CORS preflight (none is granted).
                if not self.headers.get("Content-Type", "").startswith("application/json"):
                    self._json(415, {"error": "expected application/json"})
                    return
                length = int(self.headers.get("Content-Length") or 0)
                if length > MAX_BODY:
                    self._json(413, {"error": "request too large"})
                    return
                try:
                    body = json.loads(self.rfile.read(length) or b"{}")
                except ValueError:
                    body = None
                if not isinstance(body, dict):
                    self._json(400, {"error": "body must be a JSON object"})
                    return
            try:
                self._json(200, write_item(db_path, method, m.group(1), m.group(2), body))
            except ValueError as exc:
                self._json(400, {"error": str(exc)})
            except LookupError:
                self._json(404, {"error": "not found"})
            except Exception as exc:
                log.exception("api write error")
                self._json(500, {"error": str(exc)})

        def do_POST(self):
            self._write("POST")

        def do_PUT(self):
            self._write("PUT")

        def do_DELETE(self):
            self._write("DELETE")

        def _static(self, path):
            rel = os.path.normpath(path.lstrip("/")) if path != "/" else "index.html"
            full = os.path.abspath(os.path.join(DIST, rel))
            if not full.startswith(DIST + os.sep) and full != DIST:  # path traversal guard
                self._send(403, b"forbidden", "text/plain")
                return
            if not os.path.isfile(full):
                full = os.path.join(DIST, "index.html")  # SPA fallback
            if not os.path.isfile(full):
                self._send(503, b"Frontend not built. Run: cd frontend && npm run build", "text/plain")
                return
            with open(full, "rb") as fh:
                body = fh.read()
            self._send(200, body, mimetypes.guess_type(full)[0] or "application/octet-stream")

    return Handler


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=8000)
    ap.add_argument("--db", default=data_refresh.DEFAULT_DB)
    ap.add_argument("--no-sync", action="store_true", help="serve only; don't run the Excel sync thread")
    ap.add_argument("--source", choices=["auto", "link", "file"], default="auto")
    ap.add_argument("--sources", default=data_refresh.DEFAULT_SOURCES, help="path to sources.json")
    ap.add_argument("--interval", type=float, default=5.0)
    args = ap.parse_args()

    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    init_db(args.db)
    if not args.no_sync:
        start_sync_thread(args.db, args.sources, args.source, args.interval)
    srv = ThreadingHTTPServer((args.host, args.port), make_handler(args.db))
    log.info("serving on http://%s:%d", args.host, args.port)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
