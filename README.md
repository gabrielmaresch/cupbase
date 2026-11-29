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

- Use the top filter bar to browse products by model, availability, handle, sold status, and keywords. Separate keywords with commas to require them all. Each keyword has autocomplete. Click **Filter** to apply or **Clear** to restore all products.
- In **Products**, use **New** to add a product. Search by ID or use the arrows to open a saved product. Press **Return** in a product field or click **Save product** to save. You can change the Product ID without losing its photos or keywords. Leave it blank on a new product for automatic numbering.
- Click an empty **Model**, **Sold at**, **Customer**, or **Keyword** field to see its options. Type to filter the list, then click an option or use the arrow keys and **Return**. Models show the name and size when available. Customers can be found by either name.
- **Handle** is beside **Model**. Checking **Sold** enables **Sold at**, **On**, and **Customer**. Cupbase fills in the first availability venue and today’s date. You can change either before saving.
- For unsold products, choose a venue in **Available at**. Press **Return** to add it or **Save product** to save it with your other changes. Repeat to add more, or click **×** to remove one. Saving a product as **Sold** clears its availability.
- Save a product before adding keywords or generating its QR code. Press **Return** to add a keyword, or click its **×** to remove it from that product. **Generate QR** produces a PNG with the product ID, model, and production date.
- Use **Add** in any of the five record panels. Click **Edit** or double-click a table row to edit or erase it. Click shortened text to read it in full. Cupbase protects records that are still in use.
- The **Keywords** panel shows alphabetical tags with the number of products using each keyword. Click a tag to edit it.
- Click **Add photo** in a product’s preview to open the photo form with its ID filled in. Use the arrows under the preview to switch between photos. Erasing a photo record keeps its copy in `photos/`.
- In **Macros**, use **Add products to venue** with IDs like `1-4, 8-10, 13`. **Preview** lists the products to update and any missing, sold, or already linked products. **Apply** adds the venue to the eligible products and keeps their other venues.
- **Remove all products from venue** previews and clears all availability links for one venue. The products, their other venues, and their **Sold at** records stay intact.

## Data and files

- `cupbase.db` holds the records and images. Back it up to keep your data.
- `photos/` holds local copies of images added through Browse. New files use names like `42-studio-mug-7.jpg` with the visible Product ID, a shortened model name, and the Photo ID. Cupbase keeps the file extension and reports a conflict if a name already exists.
- [cupbase_web.py](cupbase_web.py) runs the server. [web/](web/) contains the browser UI.
