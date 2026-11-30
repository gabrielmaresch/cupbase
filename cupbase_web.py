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
from datetime import date
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.parse import urlsplit

from vendor.qrcodegen import QrCode, QrSegment


ROOT = Path(__file__).resolve().parent
DB_PATH = ROOT / "cupbase.db"
# The API accepts table names from this list. SQL placeholders bind values such as IDs.
TABLES = ("products", "models", "venues", "customers", "keywords", "photos", "storage_sites")
ASSETS = {"/": "index.html", "/style.css": "style.css", "/app.js": "app.js"}
PHOTO_TYPES = {"image/jpeg", "image/png", "image/gif", "image/webp", "image/bmp",
               "image/avif", "image/heic", "image/heif"}


def upgrade_storage(db):
    """Add storage support to older databases, leaving their products unassigned."""
    with db:
        db.execute("BEGIN IMMEDIATE")
        db.execute("""
            CREATE TABLE IF NOT EXISTS storage_sites (
                storage_site_id INTEGER PRIMARY KEY,
                name TEXT NOT NULL COLLATE NOCASE UNIQUE CHECK (length(trim(name)) > 0)
            )
        """)
        # table_info returns (cid, name, type, notnull, default, pk). Index 1 is the name.
        if not any(column[1] == "storage_site_id" for column in db.execute("PRAGMA table_info(products)")):
            db.execute("ALTER TABLE products ADD COLUMN storage_site_id INTEGER REFERENCES storage_sites(storage_site_id)")


def columns_for(db, table):
    """Return column metadata for the forms and the shared save handler.

    Example for products: {"name": "price", "type": "REAL", "required": 0, "pk": 0}.
    required=0 lets the field be blank. pk=0 means it is outside the primary key.
    cid is SQLite's column position, which puts the ID column first in this schema.
    """
    # For products, (table,) is ("products",). The comma makes it a one-item tuple for the single ?.
    # Quote "notnull" as a column name and expose it to the form as "required".
    columns = [dict(column) for column in db.execute("""
        SELECT name, type, "notnull" AS required, pk
        FROM pragma_table_info(?) ORDER BY cid
    """, (table,))]
    if table == "products":
        return [column for column in columns if column["name"] != "product_key"]
    if table == "photos":
        # The photo form edits the public product ID. The photos table stores the internal key.
        for column in columns:
            if column["name"] == "product_key":
                column["name"] = "product_id"
    return columns


def dashboard(db):
    """Build the JSON snapshot used by the browser for browsing and editing.

    tables["products"]["rows"] contains entries such as
    {"product_id": "42", "sold": 0, "available_at": [3, 5], ...}.
    A sold product has available_at=None. An unsold product without venues has [].
    """
    tables = {}
    for table in TABLES:
        columns = columns_for(db, table)
        # Send file sizes in the dashboard. The preview loads image bytes separately.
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
        row["production_date"] = format_production_date(row["production_date"])
        row["available_at"] = None if row["sold"] == 1 else []
    # Example availability row: (42, 3) links product 42 to venue 3.
    for product_id, venue_id in db.execute("""
        SELECT product_id, venue_id FROM product_availability JOIN products USING (product_key)
        ORDER BY venue_id
    """):
        venues = products[str(product_id)]["available_at"]
        if venues is not None:
            venues.append(venue_id)
    # Example keyword link: {"product_id": "42", "keyword": "Glazed"}.
    links = db.execute("""
        SELECT CAST(product_id AS TEXT) AS product_id, keyword FROM product_keywords
        JOIN products USING (product_key) JOIN keywords USING (keyword_id)
        ORDER BY keyword COLLATE NOCASE
    """)
    return {"tables": tables, "links": [dict(row) for row in links], "supports_venue_on_save": True}


def field_value(value, kind):
    """Convert a submitted value to its SQLite representation.

    Examples: ("42", "INTEGER") gives 42, ("0", "BOOLEAN") gives 0,
    and ("", "REAL") gives None (SQL NULL). A BLOB arrives as base64 text.
    """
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
    """Build a filename such as 42-studio-mug-7.jpg using the upload's extension."""
    if (not isinstance(upload_name, str) or not upload_name or upload_name in (".", "..")
            or any(char in upload_name for char in ("/", "\\", "\0"))):
        raise ValueError("The uploaded photo must have a plain filename.")
    # LEFT JOIN still finds the product if it has no model. Example result: (42, "Studio Mug").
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
def copy_photo(filename, image, previous_image=None):
    """Keep the disk copy in sync if the surrounding database save fails."""
    if not image:
        raise ValueError("The uploaded photo is empty.")

    folder = ROOT / "photos"
    folder.mkdir(exist_ok=True)
    if folder.is_symlink():
        raise ValueError("The photos folder must be inside the Cupbase project.")
    target = folder / filename
    try:
        photo = target.open("xb")  # Open in binary mode and fail if the file already exists.
    except FileExistsError as error:
        # Replace a local copy only if it still matches the photo stored in the database.
        if previous_image is None or target.is_symlink() or target.read_bytes() != previous_image:
            raise PhotoNameConflict(f'A file named "{filename}" already exists in photos/.') from error
        with TemporaryDirectory(dir=folder) as staging:
            replacement = Path(staging) / "replacement"
            backup = Path(staging) / "original"
            replacement.write_bytes(image)
            backup.write_bytes(previous_image)
            replacement.replace(target)
            try:
                yield  # The caller finishes the database save while the backup is available.
            except BaseException:
                # Restore the original if saving the database record fails.
                backup.replace(target)
                raise
        return
    try:
        with photo:
            photo.write(image)
        yield
    except BaseException:
        target.unlink(missing_ok=True)
        raise


def save_availability(db, product_id, venues):
    """Replace the product's entire venue list within the caller's transaction."""
    if not isinstance(venues, list):
        raise ValueError("Available at must be a list of venues.")
    venue_ids = {int(str(venue_id)) for venue_id in venues}
    # Example result: (17, 0) means internal key 17 and unsold.
    product = db.execute("SELECT product_key, sold FROM products WHERE product_id = ?", (product_id,)).fetchone()
    if product is None:
        raise ValueError("This product no longer exists.")
    product_key, sold = product
    db.execute("DELETE FROM product_availability WHERE product_key = ?", (product_key,))
    if sold != 1:
        db.executemany("INSERT INTO product_availability (product_key, venue_id) VALUES (?, ?)",
                       ((product_key, venue_id) for venue_id in venue_ids))


def change_availability(db, product_id, venue_id, remove):
    """Add or remove one venue and return the updated list, for example [3, 5]."""
    with db:
        # Reserve the write before reading Sold so the check and link update agree.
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
    # Example: "1-3, 2, 8" returns [1, 2, 3, 8].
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
    """Preview the changes when confirmed is None. Apply only the same eligible IDs."""
    ids = parse_product_ids(text)
    plan = {"eligible": [], "missing": [], "sold": [], "linked": []}
    links = []
    # Applying a preview locks writes while the eligible IDs are checked again.
    with db:
        db.execute("BEGIN IMMEDIATE" if confirmed is not None else "BEGIN")
        if db.execute("SELECT 1 FROM venues WHERE venue_id = ?", (venue_id,)).fetchone() is None:
            raise ValueError("Choose an existing venue.")
        for product_id in ids:
            # Example result: (17, 0, 1) means internal key 17, unsold, already linked.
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
    """Return public IDs linked to this venue, such as {"eligible": ["42", "81"]}."""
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


def format_production_date(value):
    # SQLite's DATE affinity stores a standalone year as an integer.
    return f"{value:04d}" if isinstance(value, int) and 1 <= value <= 9999 else value


def validate_product_date(value, name, allow_year=False):
    if value is None:
        return
    if allow_year and re.fullmatch(r"[0-9]{4}", value) and value != "0000":
        return
    try:
        # Parsing checks the calendar. Converting back requires the exact YYYY-MM-DD spelling.
        if date.fromisoformat(value).isoformat() == value:
            return
    except ValueError:
        pass
    format_text = "YYYY or YYYY-MM-DD" if allow_year else "YYYY-MM-DD"
    raise ValueError(f"Enter a valid {name} in {format_text} format.")


def matching_keyword(db, keyword, product_key=None):
    """Return the keyword ID for a case-insensitive match, or None."""
    # EXISTS sorts an already-linked spelling first if older data contains case variants.
    # Example candidate: (5, "Glazed").
    candidates = db.execute("""
        SELECT keyword_id, keyword FROM keywords
        ORDER BY EXISTS (
            SELECT 1 FROM product_keywords WHERE keyword_id = keywords.keyword_id AND product_key = ?
        ) DESC, keyword_id
    """, (product_key,))
    search_text = keyword.casefold()
    for keyword_id, existing_text in candidates:
        if existing_text.casefold() == search_text:
            return keyword_id
    return None


def save_row(db, table, row_id, values, upload_name=None):
    """Insert when row_id is None, otherwise update that row. Return its final ID.

    For example, values={"price": ""} clears the price. If price is absent,
    the update leaves it alone. A product edit uses its old public ID to find
    the row, so values={"product_id": "42"} can change the visible ID to 42.
    """
    columns = columns_for(db, table)
    id_column = columns[0]["name"]
    saved = {
        col["name"]: field_value(values[col["name"]], col["type"])
        for col in columns if col["name"] in values and (row_id is None or not col["pk"])
    }
    if table == "photos":
        saved.pop("filename", None)
        if "image" in saved and (not saved["image"] or not photo_type("", saved["image"]).startswith("image/")):
            raise ValueError("Choose a supported image file.")
    if table == "products":
        if saved.get("sold") == 0:
            # A later sale starts with a fresh buyer, venue, and date.
            saved.update(sold_at=None, sold_on=None, customer_id=None)
        try:
            validate_product_date(saved.get("production_date"), "Production date", allow_year=True)
        except ValueError:
            # Keep an older date as entered if the edit leaves that field alone.
            previous = db.execute("SELECT production_date FROM products WHERE product_id = ?", (row_id,)).fetchone()
            if not previous or str(previous[0]) != saved["production_date"]:
                raise
        validate_product_date(saved.get("sold_on"), "Sold on date")
    auto_photo_id = table == "photos" and row_id is None and saved.get("photo_id") is None
    if table == "photos" and "product_id" in saved:
        # Translate the visible ID from the photo form to the foreign key stored in SQLite.
        product = db.execute("SELECT product_key FROM products WHERE product_id = ?",
                             (saved.pop("product_id"),)).fetchone()
        if product is None:
            raise ValueError("No product with that ID.")
        saved["product_key"] = product[0]
    # The database transaction exits first, so file copies can undo a failed save.
    with ExitStack() as uploads, db:
        previous_photo = None
        if table == "photos" and upload_name is not None and row_id is not None:
            db.execute("BEGIN IMMEDIATE")
            previous_photo = db.execute(
                "SELECT filename, image FROM photos WHERE photo_id = ?", (row_id,)
            ).fetchone()
        if table == "keywords" and saved.get("keyword"):
            db.execute("BEGIN IMMEDIATE")
            existing = matching_keyword(db, saved["keyword"])
            if existing is not None:
                if row_id is None:
                    return existing
                if existing != int(row_id):
                    raise ValueError("That keyword already exists.")
        if table == "products" and "storage_site_id" in saved:
            sold = saved.get("sold")
            if sold is None and row_id is not None:
                db.execute("BEGIN IMMEDIATE")
                product = db.execute("SELECT sold FROM products WHERE product_id = ?", (row_id,)).fetchone()
                sold = product["sold"] if product else 0
            if sold == 1:
                saved.pop("storage_site_id")
        if row_id is None:
            if table == "products":
                saved.setdefault("product_id", None)
            if saved:
                # COALESCE takes the entered ID or assigns the next one. An empty table starts at 1.
                product_id_value = """
                    COALESCE(?, (SELECT MAX(0, COALESCE(MAX(product_id), 0)) + 1 FROM products))
                """
                placeholders = ", ".join(
                    product_id_value if table == "products" and name == "product_id" else "?"
                    for name in saved
                )
                row_id = db.execute(
                    f"INSERT INTO {table} ({', '.join(saved)}) VALUES ({placeholders}) RETURNING {id_column}",
                    tuple(saved.values()),
                ).fetchone()[0]
            else:
                row_id = db.execute(f"INSERT INTO {table} DEFAULT VALUES").lastrowid
        elif table == "products" and "product_id" in saved and saved["product_id"] is None:
            raise ValueError("Enter a Product ID.")
        elif saved:
            # Example: UPDATE products SET price = ? WHERE product_id = ? with (12.50, "42").
            assignments = ", ".join(f"{name} = ?" for name in saved)
            cursor = db.execute(
                f"UPDATE {table} SET {assignments} WHERE {id_column} = ?",
                (*saved.values(), row_id),
            )
            if not cursor.rowcount:
                raise ValueError("This record no longer exists.")
        if table == "photos" and upload_name is not None:
            # Generate the filename after the insert or update has set the photo and product IDs.
            while True:
                filename = photo_filename(db, row_id, upload_name)
                previous_image = None
                if previous_photo and (previous_photo[0] or "").casefold() == filename.casefold():
                    filename, previous_image = previous_photo
                try:
                    uploads.enter_context(copy_photo(filename, saved.get("image"), previous_image))
                    break
                except PhotoNameConflict:
                    if not auto_photo_id:
                        raise
                    # A deleted photo can still have a copy on disk under this ID.
                    db.execute("UPDATE photos SET photo_id = ? WHERE photo_id = ?", (row_id + 1, row_id))
                    row_id += 1
            db.execute("UPDATE photos SET filename = ? WHERE photo_id = ?", (filename, row_id))
        if table == "products":
            # Use the new public ID for venue changes if this save renumbered the product.
            if saved.get("product_id") is not None:
                row_id = saved["product_id"]
            if saved.get("sold") == 1:
                save_availability(db, row_id, [])
            else:
                if "available_at" in values:
                    save_availability(db, row_id, values["available_at"])
                if "venue_to_add" in values:
                    # This is the venue still in the input when Save is pressed. Keep existing links.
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
        db.execute("BEGIN IMMEDIATE")
        product = db.execute("SELECT product_key FROM products WHERE product_id = ?", (product_id,)).fetchone()
        if product is None:
            raise ValueError("No product with that ID.")
        keyword_id = matching_keyword(db, keyword, product[0])
        if keyword_id is None:
            keyword_id = db.execute("INSERT INTO keywords (keyword) VALUES (?)", (keyword,)).lastrowid
        db.execute("""
            INSERT INTO product_keywords (product_key, keyword_id) VALUES (?, ?)
            ON CONFLICT(product_key, keyword_id) DO NOTHING
        """, (product[0], keyword_id))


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
    if image[4:8] == b"ftyp":
        box_end = min(len(image), int.from_bytes(image[:4]), 256)
        brands = {image[8:12], *(image[i:i + 4] for i in range(16, box_end, 4))}
        if brands & {b"avif", b"avis"}:
            return "image/avif"
        if brands & {b"heic", b"heix", b"hevc", b"hevx"}:
            return "image/heic"
        if brands & {b"mif1", b"msf1"}:
            return "image/heif"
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
    model, production_date = row
    return f"Product #{product_id}\nModel: {model or 'Not set'}\nProduction date: {format_production_date(production_date) or 'Not set'}"


def qr_png(text):
    # ECI 26 tells scanners to read the payload as UTF-8. MEDIUM is the minimum
    # correction level. The encoder can raise it if the symbol fits at the same size.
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
        # PNG filter byte 0 precedes each scanline. Repeat it to scale the row vertically.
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
        self.send_header("Content-Security-Policy", "default-src 'self'; img-src 'self' blob:; frame-ancestors 'none'")
        self.end_headers()
        self.wfile.write(content)

    def send_json(self, data, status=200):
        self.respond(json.dumps(data).encode(), "application/json", status)

    def local_hosts(self):
        port = self.server.server_port
        return (f"127.0.0.1:{port}", f"localhost:{port}")

    @staticmethod
    def database():
        # mode=rw makes a missing database an error instead of creating an empty one.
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
                    # Read every table in the same snapshot so links and records agree.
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
        with CupbaseHandler.database() as db:
            upgrade_storage(db)
        print("Cupbase is ready at http://127.0.0.1:8000", flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass
