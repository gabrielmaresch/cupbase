"""Run the local Cupbase browser interface with python3 cupbase_web.py."""

import base64
import json
import mimetypes
import re
import sqlite3
import struct
import unicodedata
import zlib
from contextlib import ExitStack, closing, contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit

from vendor.qrcodegen import QrCode, QrSegment


ROOT = Path(__file__).resolve().parent
DB_PATH = ROOT / "cupbase.db"
TABLES = ("products", "models", "venues", "customers", "keywords", "photos")
ASSETS = {"/": "index.html", "/style.css": "style.css", "/app.js": "app.js"}
PHOTO_TYPES = {"image/jpeg", "image/png", "image/gif", "image/webp", "image/bmp",
               "image/avif", "image/heic", "image/heif"}


def columns_for(db, table):
    # Example column for products: {"name": "price", "type": "REAL", "required": 0, "pk": 0}
    columns = [dict(column) for column in db.execute("""
        SELECT name, type, "notnull" AS required, pk
        FROM pragma_table_info(?) ORDER BY cid
    """, (table,))]
    if table == "products":
        return [column for column in columns if column["name"] != "product_key"]
    if table == "photos":
        for column in columns:
            if column["name"] == "product_key":
                column["name"] = "product_id"
    return columns


def dashboard(db):
    tables = {}
    for table in TABLES:
        columns = columns_for(db, table)
        projection = ", ".join(
            f"length({col['name']}) AS {col['name']}" if col["type"] == "BLOB" else col["name"]
            for col in columns
        )
        source = "photos JOIN products USING (product_key)" if table == "photos" else table
        records = [dict(row) for row in db.execute(f"SELECT {projection} FROM {source} ORDER BY {columns[0]['name']}")]
        for record in records:
            if "product_id" in record:
                # Keep the full SQLite integer range when sending a visible ID to JavaScript.
                record["product_id"] = str(record["product_id"])
        tables[table] = {"columns": columns, "rows": records}
    products = {row["product_id"]: row for row in tables["products"]["rows"]}
    for row in products.values():
        row["available_at"] = None if row["sold"] == 1 else []
    for product_id, venue_id in db.execute("""
        SELECT product_id, venue_id FROM product_availability JOIN products USING (product_key)
        ORDER BY venue_id
    """):
        venues = products[str(product_id)]["available_at"]
        if venues is not None:
            venues.append(venue_id)
    links = db.execute("""
        SELECT CAST(product_id AS TEXT) AS product_id, keyword FROM product_keywords
        JOIN products USING (product_key) JOIN keywords USING (keyword_id)
        ORDER BY keyword COLLATE NOCASE
    """)
    return {"tables": tables, "links": [dict(row) for row in links], "supports_venue_on_save": True}


def field_value(value, kind):
    if value is None or value == "":
        return None
    if kind == "BLOB":
        return base64.b64decode(value, validate=True)
    if kind == "BOOLEAN":
        if value not in (0, 1, "0", "1"):
            raise ValueError("A checkbox value must be 0 or 1.")
        return int(value)
    if kind in ("INTEGER", "INT"):
        return int(str(value))
    if kind == "REAL":
        return float(value)
    return str(value)


def photo_filename(db, photo_id, upload_name):
    if (not isinstance(upload_name, str) or not upload_name or upload_name in (".", "..")
            or any(char in upload_name for char in ("/", "\\", "\0"))):
        raise ValueError("The uploaded photo must have a plain filename.")
    product_id, model = db.execute("""
        SELECT products.product_id, models.name
        FROM photos JOIN products USING (product_key) LEFT JOIN models USING (model_id)
        WHERE photo_id = ?
    """, (photo_id,)).fetchone()
    name = unicodedata.normalize("NFKC", model or "").lower()
    slug = re.sub(r"[\W_]+", "-", name).strip("-")[:32].rstrip("-") or "no-model"
    return f"{product_id}-{slug}-{photo_id}{Path(upload_name).suffix}"


class PhotoNameConflict(ValueError):
    pass


@contextmanager
def copy_photo(filename, image):
    if not image:
        raise ValueError("The uploaded photo is empty.")

    folder = ROOT / "photos"
    folder.mkdir(exist_ok=True)
    if folder.is_symlink():
        raise ValueError("The photos folder must be inside the Cupbase project.")
    target = folder / filename
    try:
        photo = target.open("xb")
    except FileExistsError as error:
        raise PhotoNameConflict(f'A file named "{filename}" already exists in photos/.') from error
    try:
        with photo:
            photo.write(image)
        yield
    except BaseException:
        target.unlink(missing_ok=True)
        raise


def save_availability(db, product_id, venues):
    if not isinstance(venues, list):
        raise ValueError("Available at must be a list of venues.")
    venue_ids = {int(str(venue_id)) for venue_id in venues}
    product = db.execute("SELECT product_key, sold FROM products WHERE product_id = ?", (product_id,)).fetchone()
    if product is None:
        raise ValueError("This product no longer exists.")
    product_key, sold = product
    db.execute("DELETE FROM product_availability WHERE product_key = ?", (product_key,))
    if sold != 1:
        db.executemany("INSERT INTO product_availability (product_key, venue_id) VALUES (?, ?)",
                       ((product_key, venue_id) for venue_id in venue_ids))


def change_availability(db, product_id, venue_id, remove):
    with db:
        db.execute("BEGIN IMMEDIATE")
        product = db.execute("SELECT product_key, sold FROM products WHERE product_id = ?", (product_id,)).fetchone()
        if product is None or product[1] == 1:
            raise ValueError("Choose an unsold product.")
        link = (product[0], venue_id)
        if remove:
            db.execute("DELETE FROM product_availability WHERE product_key = ? AND venue_id = ?", link)
        else:
            db.execute("INSERT INTO product_availability VALUES (?, ?) ON CONFLICT DO NOTHING", link)
        return [row[0] for row in db.execute(
            "SELECT venue_id FROM product_availability WHERE product_key = ? ORDER BY venue_id",
            (product[0],),
        )]


def parse_product_ids(text):
    ids = set()
    for part in text.split(","):
        match = re.fullmatch(r"(-?[0-9]+)(?:\s*-\s*(-?[0-9]+))?", part.strip())
        if not match:
            raise ValueError("Enter Product IDs or ranges separated by commas, such as 1-4, 8, 10-13.")
        start = int(match[1])
        end = int(match[2]) if match[2] is not None else start
        if not -(2**63) <= start <= end < 2**63:
            raise ValueError("Use valid integer IDs and put the lower ID first in each range.")
        if end - start >= 10_000:
            raise ValueError("Use at most 10,000 Product IDs per batch.")
        ids.update(range(start, end + 1))
        if len(ids) > 10_000:
            raise ValueError("Use at most 10,000 Product IDs per batch.")
    return sorted(ids)


def batch_add_venue(db, venue_id, text, confirmed=None):
    ids = parse_product_ids(text)
    plan = {"eligible": [], "missing": [], "sold": [], "linked": []}
    links = []
    with db:
        db.execute("BEGIN IMMEDIATE" if confirmed is not None else "BEGIN")
        if db.execute("SELECT 1 FROM venues WHERE venue_id = ?", (venue_id,)).fetchone() is None:
            raise ValueError("Choose an existing venue.")
        for product_id in ids:
            row = db.execute("""
                SELECT product_key, sold, EXISTS (
                    SELECT 1 FROM product_availability
                    WHERE product_key = products.product_key AND venue_id = ?
                )
                FROM products WHERE product_id = ?
            """, (venue_id, product_id)).fetchone()
            if row is None:
                group = "missing"
            elif row[1] == 1:
                group = "sold"
            elif row[2]:
                group = "linked"
            else:
                group = "eligible"
                links.append((row[0], venue_id))
            plan[group].append(str(product_id))
        if confirmed is not None:
            if confirmed != plan["eligible"]:
                raise ValueError("The eligible products changed. Preview the batch again.")
            db.executemany("INSERT INTO product_availability VALUES (?, ?)", links)
    return plan


def batch_remove_venue(db, venue_id, confirmed=None):
    with db:
        db.execute("BEGIN IMMEDIATE" if confirmed is not None else "BEGIN")
        if db.execute("SELECT 1 FROM venues WHERE venue_id = ?", (venue_id,)).fetchone() is None:
            raise ValueError("Choose an existing venue.")
        eligible = [str(row[0]) for row in db.execute("""
            SELECT product_id FROM product_availability JOIN products USING (product_key)
            WHERE venue_id = ? ORDER BY product_id
        """, (venue_id,))]
        if confirmed is not None:
            if confirmed != eligible:
                raise ValueError("The linked products changed. Preview the removal again.")
            db.execute("DELETE FROM product_availability WHERE venue_id = ?", (venue_id,))
    return {"eligible": eligible}


def save_row(db, table, row_id, values, upload_name=None):
    # An omitted field is untouched on edit. This also retains existing photo files.
    columns = columns_for(db, table)
    record_id = columns[0]["name"]
    saved = {
        col["name"]: field_value(values[col["name"]], col["type"])
        for col in columns if col["name"] in values and (row_id is None or not col["pk"])
    }
    if table == "photos":
        saved.pop("filename", None)
    auto_photo_id = table == "photos" and row_id is None and saved.get("photo_id") is None
    if table == "photos" and "product_id" in saved:
        product = db.execute("SELECT product_key FROM products WHERE product_id = ?",
                             (saved.pop("product_id"),)).fetchone()
        if product is None:
            raise ValueError("No product with that ID.")
        saved["product_key"] = product[0]
    with ExitStack() as uploads, db:
        if row_id is None:
            if table == "products":
                saved.setdefault("product_id", None)
            if saved:
                next_id = "coalesce(?, (SELECT max(0, coalesce(max(product_id), 0)) + 1 FROM products))"
                placeholders = ", ".join(next_id if table == "products" and name == "product_id" else "?"
                                         for name in saved)
                row_id = db.execute(
                    f"INSERT INTO {table} ({', '.join(saved)}) VALUES ({placeholders}) RETURNING {record_id}",
                    tuple(saved.values()),
                ).fetchone()[0]
            else:
                row_id = db.execute(f"INSERT INTO {table} DEFAULT VALUES").lastrowid
        elif table == "products" and "product_id" in saved and saved["product_id"] is None:
            raise ValueError("Enter a Product ID.")
        elif saved:
            assignments = ", ".join(f"{name} = ?" for name in saved)
            cursor = db.execute(
                f"UPDATE {table} SET {assignments} WHERE {record_id} = ?",
                (*saved.values(), row_id),
            )
            if not cursor.rowcount:
                raise ValueError("This record no longer exists.")
        if table == "photos" and upload_name is not None:
            while True:
                filename = photo_filename(db, row_id, upload_name)
                try:
                    uploads.enter_context(copy_photo(filename, saved.get("image")))
                    break
                except PhotoNameConflict:
                    if not auto_photo_id:
                        raise
                    # A deleted photo can still have a copy on disk under this ID.
                    db.execute("UPDATE photos SET photo_id = ? WHERE photo_id = ?", (row_id + 1, row_id))
                    row_id += 1
            db.execute("UPDATE photos SET filename = ? WHERE photo_id = ?", (filename, row_id))
        if table == "products":
            if saved.get("product_id") is not None:
                row_id = saved["product_id"]
            if saved.get("sold") == 1:
                save_availability(db, row_id, [])
            else:
                if "available_at" in values:
                    save_availability(db, row_id, values["available_at"])
                if "venue_to_add" in values:
                    db.execute("""
                        INSERT INTO product_availability (product_key, venue_id)
                        SELECT product_key, ? FROM products WHERE product_id = ? AND sold IS NOT 1
                        ON CONFLICT DO NOTHING
                    """, (int(str(values["venue_to_add"])), row_id))
    return row_id


def erase_row(db, table, row_id):
    record_id = columns_for(db, table)[0]["name"]
    try:
        with db:
            cursor = db.execute(f"DELETE FROM {table} WHERE {record_id} = ?", (int(str(row_id)),))
            if not cursor.rowcount:
                raise ValueError("This record no longer exists.")
    except sqlite3.IntegrityError as error:
        if error.sqlite_errorname == "SQLITE_CONSTRAINT_FOREIGNKEY":
            raise ValueError("This record is still in use. Remove its links before erasing it.") from error
        raise


def link_keyword(db, product_id, keyword):
    # Create the keyword and link it in one transaction.
    if not keyword:
        raise ValueError("Enter a keyword.")
    with db:
        product = db.execute("SELECT product_key FROM products WHERE product_id = ?", (product_id,)).fetchone()
        if product is None:
            raise ValueError("No product with that ID.")
        db.execute(
            "INSERT INTO keywords (keyword) VALUES (?) ON CONFLICT(keyword) DO NOTHING", (keyword,)
        )
        db.execute("""
            INSERT INTO product_keywords (product_key, keyword_id)
            SELECT ?, keyword_id FROM keywords WHERE keyword = ?
            ON CONFLICT(product_key, keyword_id) DO NOTHING
        """, (product[0], keyword))


def unlink_keyword(db, product_id, keyword):
    # Remove the link for this product. The keyword stays in the keywords table.
    with db:
        db.execute("""
            DELETE FROM product_keywords
            WHERE product_key = (SELECT product_key FROM products WHERE product_id = ?)
                AND keyword_id = (SELECT keyword_id FROM keywords WHERE keyword = ?)
        """, (product_id, keyword))


def photo_type(filename, image):
    for signature, kind in ((b"\xff\xd8\xff", "jpeg"), (b"\x89PNG", "png"), (b"GIF8", "gif"),
                            (b"BM", "bmp")):
        if image.startswith(signature):
            return f"image/{kind}"
    if image[:4] == b"RIFF" and image[8:12] == b"WEBP":
        return "image/webp"
    guessed = mimetypes.guess_type(filename or "")[0]
    return guessed if guessed in PHOTO_TYPES else "application/octet-stream"


def product_qr_text(db, product_id):
    # Example: "Product #12\nModel: Studio Mug\nProduction date: 2026-11-29"
    row = db.execute("""
        SELECT models.name, products.production_date
        FROM products LEFT JOIN models USING (model_id) WHERE product_id = ?
    """, (product_id,)).fetchone()
    if row is None:
        return None
    model, date = row
    return f"Product #{product_id}\nModel: {model or 'Not set'}\nProduction date: {date or 'Not set'}"


def qr_png(text):
    segments = [QrSegment.make_eci(26), QrSegment.make_bytes(text.encode("utf-8"))]
    code = QrCode.encode_segments(segments, QrCode.Ecc.MEDIUM)
    scale, border = 8, 4
    size = code.get_size()
    width = (size + 2 * border) * scale
    rows = []
    for y in range(-border, size + border):
        pixels = b"".join(
            (b"\x00" if code.get_module(x, y) else b"\xff") * scale
            for x in range(-border, size + border)
        )
        rows.append((b"\x00" + pixels) * scale)

    def chunk(kind, payload):
        return struct.pack(">I", len(payload)) + kind + payload + struct.pack(">I", zlib.crc32(kind + payload))

    header = struct.pack(">IIBBBBB", width, width, 8, 0, 0, 0, 0)
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header)
            + chunk(b"IDAT", zlib.compress(b"".join(rows))) + chunk(b"IEND", b""))


class CupbaseHandler(BaseHTTPRequestHandler):
    def respond(self, content, content_type, status=200):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(content)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Content-Security-Policy", "default-src 'self'; frame-ancestors 'none'")
        self.end_headers()
        self.wfile.write(content)

    def send_json(self, data, status=200):
        self.respond(json.dumps(data).encode(), "application/json", status)

    def local_hosts(self):
        port = self.server.server_port
        return (f"127.0.0.1:{port}", f"localhost:{port}")

    def database(self):
        db = sqlite3.connect(DB_PATH.as_uri() + "?mode=rw", uri=True)
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA foreign_keys = ON")
        return closing(db)

    def do_GET(self):
        if self.headers.get("Host") not in self.local_hosts():
            return self.send_json({"error": "Use the local Cupbase address."}, 403)
        path = urlsplit(self.path).path
        try:
            if path in ASSETS:
                filename = ASSETS[path]
                return self.respond((ROOT / "web" / filename).read_bytes(), mimetypes.guess_type(filename)[0])
            if path == "/api/data":
                with self.database() as db:
                    db.execute("BEGIN")
                    snapshot = dashboard(db)
                return self.send_json(snapshot)
            if path.startswith("/api/qr/"):
                product_id = int(path.removeprefix("/api/qr/"))
                with self.database() as db:
                    payload = product_qr_text(db, product_id)
                if payload is not None:
                    return self.respond(qr_png(payload), "image/png")
            if path.startswith("/api/photo/"):
                with self.database() as db:
                    photo = db.execute("SELECT filename, image FROM photos WHERE photo_id = ?",
                                       (int(path.split("/")[-1]),)).fetchone()
                if photo and photo["image"]:
                    return self.respond(photo["image"], photo_type(photo["filename"], photo["image"]))
        except (ValueError, OverflowError, sqlite3.Error) as error:
            return self.send_json({"error": str(error)}, 400)
        self.send_json({"error": "Page or photo not found."}, 404)

    def do_POST(self):
        origin = self.headers.get("Origin")
        if (self.headers.get("Host") not in self.local_hosts()
                or (origin and origin not in [f"http://{host}" for host in self.local_hosts()])
                or self.headers.get_content_type() != "application/json"):
            return self.send_json({"error": "Only local Cupbase requests are accepted."}, 403)
        try:
            size = int(self.headers.get("Content-Length", 0))
            if not 0 < size <= 48 * 1024 * 1024:
                raise ValueError("The request is empty or the selected files are too large.")
            data = json.loads(self.rfile.read(size))
            path = urlsplit(self.path).path
            with self.database() as db:
                if path == "/api/keyword":
                    link_keyword(db, int(data["product_id"]), data["keyword"].strip())
                    return self.send_json({"saved": True})
                if path == "/api/keyword/remove":
                    unlink_keyword(db, int(data["product_id"]), data["keyword"])
                    return self.send_json({"removed": True})
                if path in ("/api/availability", "/api/availability/remove"):
                    venues = change_availability(db, int(data["product_id"]), int(data["venue_id"]),
                                                 path.endswith("/remove"))
                    return self.send_json({"available_at": venues})
                if path in ("/api/macros/venue/preview", "/api/macros/venue/apply",
                            "/api/macros/venue/remove/preview", "/api/macros/venue/remove/apply"):
                    confirmed = data.get("confirmed") if path.endswith("/apply") else None
                    if path.endswith("/apply") and (not isinstance(confirmed, list) or not confirmed):
                        raise ValueError("Preview the batch before applying it.")
                    venue_id = int(data["venue_id"])
                    plan = (batch_remove_venue(db, venue_id, confirmed) if "/remove/" in path
                            else batch_add_venue(db, venue_id, data["ids"], confirmed))
                    return self.send_json(plan)
                if path.startswith("/api/table/"):
                    table, separator, action = path.removeprefix("/api/table/").partition("/")
                    if table in TABLES and action == "erase" and table != "products":
                        erase_row(db, table, data["id"])
                        return self.send_json({"erased": True})
                    if table in TABLES and not separator:
                        row_id = save_row(db, table, data.get("id"), data["values"], data.get("upload_name"))
                        return self.send_json({"id": str(row_id) if table == "products" else row_id})
        except (ValueError, OverflowError, TypeError, KeyError, OSError, sqlite3.Error) as error:
            return self.send_json({"error": str(error)}, 400)
        self.send_json({"error": "Page not found."}, 404)


if __name__ == "__main__":
    with ThreadingHTTPServer(("127.0.0.1", 8000), CupbaseHandler) as server:
        print("Cupbase is ready at http://127.0.0.1:8000", flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass
