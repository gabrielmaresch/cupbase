CREATE TABLE venues (
venue_id INTEGER PRIMARY KEY,
name TEXT,
date DATE,
location TEXT
);

CREATE TABLE models (
model_id INTEGER PRIMARY KEY,
name TEXT,
size TEXT,
description TEXT
);


CREATE TABLE customers (
customer_id INTEGER PRIMARY KEY,
surname TEXT,
given_name TEXT
);

CREATE TABLE keywords (
    keyword_id INTEGER PRIMARY KEY,
    keyword TEXT NOT NULL UNIQUE
);

CREATE TABLE storage_sites (
    storage_site_id INTEGER PRIMARY KEY,
    name TEXT NOT NULL UNIQUE
);

-- Other tables link to product_key so product_id can be edited.
CREATE TABLE products (
    product_key INTEGER PRIMARY KEY,
    product_id INTEGER NOT NULL UNIQUE CHECK (typeof(product_id) = 'integer'),
    model_id TEXT,
    production_date DATE,    
    price REAL,
    sold BOOLEAN NOT NULL DEFAULT 0 CHECK (sold IN (0, 1)),
    sold_at INT,
    customer_id INT,
    handle BOOLEAN NOT NULL DEFAULT 0 CHECK (handle IN (0, 1)),
    sold_on DATE,
    storage_site_id INTEGER,

    FOREIGN KEY (model_id)
        REFERENCES models(model_id),
    
    FOREIGN KEY (customer_id)
        REFERENCES customers(customer_id),

    FOREIGN KEY (sold_at)
        REFERENCES venues(venue_id),

    FOREIGN KEY (storage_site_id)
        REFERENCES storage_sites(storage_site_id)
);

-- One row per product-keyword pair lets both sides have multiple links.
CREATE TABLE product_keywords (
    product_key INTEGER NOT NULL,
    keyword_id INTEGER NOT NULL,

    PRIMARY KEY (product_key, keyword_id),

    FOREIGN KEY (product_key)
        REFERENCES products(product_key),

    FOREIGN KEY (keyword_id)
        REFERENCES keywords(keyword_id)
);

-- Each row links one unsold product to one venue.
CREATE TABLE product_availability (
    product_key INTEGER NOT NULL,
    venue_id INTEGER NOT NULL,

    PRIMARY KEY (product_key, venue_id),

    FOREIGN KEY (product_key)
        REFERENCES products(product_key),

    FOREIGN KEY (venue_id)
        REFERENCES venues(venue_id)
);


CREATE TABLE photos (
    photo_id INTEGER PRIMARY KEY,
    product_key INTEGER NOT NULL,
    filename TEXT,
    image BLOB,
    qrcode BLOB,

    FOREIGN KEY (product_key)
        REFERENCES products(product_key)
);
