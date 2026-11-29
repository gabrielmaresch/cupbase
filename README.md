# Cupbase

A local database for artisan shops. Track products, models, and sales, attach photos and keywords, and generate product QR codes.

## Run locally

If `cupbase.db` is missing, create it once from [schema.sql](schema.sql).

```sh
sqlite3 cupbase.db < schema.sql
```

Start the app with Python 3.

```sh
python3 cupbase_web.py
```

Open [http://127.0.0.1:8000](http://127.0.0.1:8000). No Python packages to install. Press **Ctrl+C** in the terminal to stop the server.

If you see `Address already in use`, open the URL above first. If Cupbase is already running, reload the page. To restart it, press **Ctrl+C** in the terminal running Cupbase, then run `python3 cupbase_web.py` again.

## Use Cupbase

- Use the top filter bar to browse products by model, handle, sold status, and keyword. Combine filters as needed, then click **Filter**. **Clear** restores all products.
- In **Products**, use **New** to add a product. Search by ID or use the arrows to open a saved product. You can change the Product ID without losing its photos or keywords. Leave it blank on a new product for automatic numbering.
- Click an empty **Model**, **Sold at**, **Customer**, or **Keyword** field to see its options. Type to filter the list, then click an option or use the arrow keys and **Return**. Models show the name and size when available. Customers can be found by either name.
- **Sold at** and **Customer** become available when **Sold** is checked. Use **Handle** to record whether the product has a handle.
- Save a product before adding keywords or generating its QR code. Press **Return** to add a keyword, or click its **×** to remove it from that product. **Generate QR** produces a PNG with the product ID, model, and production date.
- Use **Add** in any of the five record tables. Double-click a row to edit it. In **Photos**, attach an image to a product ID to see it in that product’s preview.

## Data and files

- `cupbase.db` holds the records and images. Back it up to keep your data.
- `photos/` holds local copies of images added through Browse. Cupbase keeps the original filenames and reports a conflict if a name already exists.
- [cupbase_web.py](cupbase_web.py) runs the server. [web/](web/) contains the browser UI.
