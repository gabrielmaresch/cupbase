"""Run the local Cupbase browser interface with python3 cupbase_web.py."""

import base64
import json
import mimetypes
import sqlite3
import struct
import zlib
from contextlib import closing, contextmanager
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
    links = db.execute("""
        SELECT CAST(product_id AS TEXT) AS product_id, keyword FROM product_keywords
        JOIN products USING (product_key) JOIN keywords USING (keyword_id)
        ORDER BY keyword COLLATE NOCASE
    """)
    return {"tables": tables, "links": [dict(row) for row in links]}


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


@contextmanager
def copy_photo(filename, image):
    if filename is None:
        yield
        return
    if (not isinstance(filename, str) or not filename or filename in (".", "..")
            or any(char in filename for char in ("/", "\\", "\0"))):
        raise ValueError("The uploaded photo must have a plain filename.")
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
        raise ValueError(f'A file named "{filename}" already exists in photos/.') from error
    try:
        with photo:
            photo.write(image)
        yield
    except BaseException:
        target.unlink(missing_ok=True)
        raise


def save_row(db, table, row_id, values, upload_name=None):
    # An omitted field is untouched on edit. This also retains existing photo files.
    columns = columns_for(db, table)
    record_id = columns[0]["name"]
    saved = {
        col["name"]: field_value(values[col["name"]], col["type"])
        for col in columns if col["name"] in values and (row_id is None or not col["pk"])
    }
    if table == "photos" and "product_id" in saved:
        product = db.execute("SELECT product_key FROM products WHERE product_id = ?",
                             (saved.pop("product_id"),)).fetchone()
        if product is None:
            raise ValueError("No product with that ID.")
        saved["product_key"] = product[0]
    with copy_photo(upload_name if table == "photos" else None, saved.get("image")), db:
        if row_id is None:
            if table == "products":
                saved.setdefault("product_id", None)
            if not saved:
                return db.execute(f"INSERT INTO {table} DEFAULT VALUES").lastrowid
            next_id = "coalesce(?, (SELECT max(0, coalesce(max(product_id), 0)) + 1 FROM products))"
            placeholders = ", ".join(next_id if table == "products" and name == "product_id" else "?"
                                     for name in saved)
            return db.execute(
                f"INSERT INTO {table} ({', '.join(saved)}) VALUES ({placeholders}) RETURNING {record_id}",
                tuple(saved.values()),
            ).fetchone()[0]
        if table == "products" and "product_id" in saved and saved["product_id"] is None:
            raise ValueError("Enter a Product ID.")
        if saved:
            assignments = ", ".join(f"{name} = ?" for name in saved)
            cursor = db.execute(
                f"UPDATE {table} SET {assignments} WHERE {record_id} = ?",
                (*saved.values(), row_id),
            )
            if not cursor.rowcount:
                raise ValueError("This record no longer exists.")
    return saved.get("product_id", row_id) if table == "products" else row_id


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
                    return self.send_json(dashboard(db))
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
                table = path.removeprefix("/api/table/")
                if table in TABLES and path.startswith("/api/table/"):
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
