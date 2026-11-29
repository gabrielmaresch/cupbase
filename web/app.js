const byId = id => document.getElementById(id);
const productFields = ["product_id", "model_id", "production_date", "price", "sold_at", "customer_id"];
const lookupFields = { model_id: "model", sold_at: "venue", customer_id: "customer" };
const recordTables = ["models", "venues", "customers", "keywords", "photos"];
let data;
let current = null;
let edit = null;
let filters = {};

async function request(path, body) {
  const options = body === undefined ? {} : {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body)
  };
  const response = await fetch(path, options);
  const result = await response.json();
  if (!response.ok) throw new Error(result.error);
  return result;
}

function status(message = "", isError = false) {
  byId("status").textContent = message;
  byId("status").toggleAttribute("data-error", isError);
}

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function label(name) {
  return name.replaceAll("_", " ").replace(/^./, letter => letter.toUpperCase());
}

function autocomplete(input, options) {
  const wrapper = element("div", undefined, "autocomplete");
  const list = element("div", undefined, "autocomplete-list");
  list.id = `${input.id}-options`;
  list.setAttribute("role", "listbox");
  list.setAttribute("aria-label", input.labels?.[0]?.textContent ?? "Suggestions");
  input.before(wrapper);
  wrapper.append(input, list);
  input.setAttribute("role", "combobox");
  input.setAttribute("aria-autocomplete", "list");
  input.setAttribute("aria-controls", list.id);
  let matches = [];
  let active = -1;

  function close() {
    list.hidden = true;
    active = -1;
    input.setAttribute("aria-expanded", "false");
    input.removeAttribute("aria-activedescendant");
  }

  function pick(option) {
    input.value = option.label;
    input.dataset.choiceId = String(option.value);
    close();
  }

  function show() {
    close();
    if (input.disabled) return;
    const query = input.value.trim().toLowerCase();
    matches = options().filter(option =>
      option.label.toLowerCase().includes(query) || option.alternate?.toLowerCase().includes(query));
    list.replaceChildren(...matches.map((option, index) => {
      const row = element("div", option.label, "autocomplete-option");
      row.id = `${list.id}-${index}`;
      row.setAttribute("role", "option");
      row.setAttribute("aria-selected", "false");
      if (option.detail) row.append(element("small", option.detail));
      row.addEventListener("click", () => pick(option));
      return row;
    }));
    list.hidden = matches.length === 0;
    input.setAttribute("aria-expanded", String(!list.hidden));
  }

  list.addEventListener("mousedown", event => event.preventDefault());
  input.addEventListener("focus", show);
  input.addEventListener("click", () => { if (!input.value) show(); });
  input.addEventListener("blur", close);
  input.addEventListener("input", () => {
    delete input.dataset.choiceId;
    show();
  });
  input.addEventListener("keydown", event => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      if (list.hidden) show();
      if (list.hidden) return;
      event.preventDefault();
      const next = event.key === "ArrowDown" ? active + 1 : active < 0 ? matches.length - 1 : active - 1;
      active = Math.max(0, Math.min(next, matches.length - 1));
      Array.from(list.children).forEach((row, index) => row.setAttribute("aria-selected", String(index === active)));
      const row = list.children[active];
      input.setAttribute("aria-activedescendant", row.id);
      row.scrollIntoView({ block: "nearest" });
    } else if (event.key === "Enter") {
      if (active >= 0) {
        pick(matches[active]);
        if (input.id !== "keyword") event.preventDefault();
      } else close();
    } else if (event.key === "Escape" && !list.hidden) {
      close();
      event.preventDefault();
    }
  });
  close();
}

function productOptions(field) {
  if (!data) return [];
  const sources = { model_id: "models", sold_at: "venues", customer_id: "customers" };
  const source = sources[field];
  const primaryKey = data.tables[source].columns[0].name;
  const options = data.tables[source].rows.map(row => {
    const value = row[primaryKey];
    if (source === "models") {
      const model = row.name?.trim() || "(unnamed)";
      const size = row.size?.trim();
      return { value, label: size ? `${model} - ${size}` : model, detail: row.description };
    }
    const caption = name => `${name || "(unnamed)"} (#${value})`;
    if (source !== "customers") return { value, label: caption(row.name) };
    const givenFirst = [row.given_name, row.surname].filter(Boolean).join(" ");
    const surnameFirst = [row.surname, row.given_name].filter(Boolean).join(" ");
    return { value, label: caption(givenFirst), alternate: caption(surnameFirst) };
  });
  const counts = new Map();
  for (const option of options) counts.set(option.label, (counts.get(option.label) ?? 0) + 1);
  for (const option of options) if (counts.get(option.label) === 1) delete option.detail;
  return options.sort((a, b) => a.label.localeCompare(b.label));
}

function selectedOption(input, options) {
  const selected = options.find(option => String(option.value) === input.dataset.choiceId);
  if (selected) return selected;
  const text = input.value.trim().toLowerCase();
  const exact = options.filter(option =>
    option.label.toLowerCase() === text || option.alternate?.toLowerCase() === text);
  return exact.length === 1 ? exact[0] : undefined;
}

function keywordOptions() {
  return (data?.tables.keywords.rows ?? [])
    .map(row => ({ label: row.keyword, value: row.keyword }))
    .sort((a, b) => a.label.localeCompare(b.label));
}

function matchingProducts() {
  let models;
  if (filters.modelId) models = new Set([filters.modelId]);
  else if (filters.model) {
    models = new Set(productOptions("model_id")
      .filter(option => option.label.toLowerCase().includes(filters.model))
      .map(option => String(option.value)));
  }
  const keywordProducts = filters.keyword && new Set(data.links
    .filter(row => {
      const keyword = row.keyword.toLowerCase();
      return filters.exactKeyword ? keyword === filters.keyword : keyword.includes(filters.keyword);
    })
    .map(row => row.product_id));
  const matchesFlag = (value, choice) => !choice || (value === 1) === (choice === "1");
  return data.tables.products.rows.filter(row =>
    (!models || models.has(String(row.model_id))) &&
    matchesFlag(row.handle, filters.handle) &&
    matchesFlag(row.sold, filters.sold) &&
    (!keywordProducts || keywordProducts.has(row.product_id)));
}

function toggleSaleFields() {
  for (const name of ["sold_at", "customer_id"]) byId(name).disabled = !byId("sold").checked;
}

function navigation() {
  const products = matchingProducts();
  const index = products.findIndex(row => row.product_id === current?.product_id);
  byId("filter-count").textContent = `${products.length} ${products.length === 1 ? "product" : "products"}`;
  byId("previous").disabled = !products.length || index === 0;
  byId("next").disabled = !products.length || index === products.length - 1;
  return { products, index };
}

function move(direction) {
  if (!data) return;
  const { products, index } = navigation();
  const next = index >= 0 ? index + direction : direction > 0 ? 0 : products.length - 1;
  if (products[next]) showProduct(products[next]);
}

function showProduct(product) {
  current = product;
  byId("search-id").value = product?.product_id ?? "";
  byId("product_id").required = Boolean(product);
  byId("product_id").placeholder = product ? "Enter a unique ID" : "Auto if blank";
  byId("sold").checked = product?.sold === 1;
  byId("handle").checked = product?.handle === 1;
  byId("product-qr").disabled = !product;
  for (const name of productFields) {
    const value = product?.[name];
    const input = byId(name);
    if (name in lookupFields) {
      const option = productOptions(name).find(option => String(option.value) === String(value));
      input.value = option?.label ?? "";
      delete input.dataset.choiceId;
      if (option) input.dataset.choiceId = String(option.value);
    } else {
      input.value = value ?? "";
    }
  }
  byId("product-position").textContent = product ? `Product #${product.product_id}` : "New product";
  toggleSaleFields();
  navigation();
  byId("keyword").value = "";
  renderKeywords();
  renderPhotos();
  status();
}

function renderKeywords() {
  byId("keyword").disabled = !current;
  byId("keyword").placeholder = current
    ? "Type a keyword, then press Return" : "Save the product to add keywords";
  const tags = data.links.filter(row => row.product_id === current?.product_id);
  byId("keyword-tags").replaceChildren(...tags.map(row => {
    const tag = element("span", row.keyword, "tag");
    const remove = element("button", "×", "tag-remove");
    remove.type = "button";
    remove.setAttribute("aria-label", `Remove ${row.keyword} from this product`);
    remove.addEventListener("click", async () => {
      remove.disabled = true;
      try {
        await request("/api/keyword/remove", row);
        data.links = data.links.filter(link =>
          link.product_id !== row.product_id || link.keyword !== row.keyword);
        renderKeywords();
        navigation();
        status("Keyword removed.");
      } catch (error) {
        remove.disabled = false;
        status(error.message, true);
      }
    });
    tag.append(remove);
    return tag;
  }));
}

function renderPhotos() {
  const photos = data.tables.photos.rows.filter(row => row.product_id === current?.product_id && row.image);
  const image = byId("photo-image");
  const empty = byId("photo-empty");
  const emptyText = empty.lastElementChild;
  byId("photo-count").textContent = `${photos.length} photo${photos.length === 1 ? "" : "s"}`;
  const options = photos.length > 1 ? photos.map((_, index) => {
    const button = element("button", `Photo ${index + 1}`);
    button.addEventListener("click", () => show(index));
    return button;
  }) : [];
  byId("photo-options").replaceChildren(...options);

  function show(index) {
    const photo = photos[index];
    image.hidden = !photo;
    empty.hidden = Boolean(photo);
    byId("photo-name").textContent = photo?.filename || "";
    if (photo) {
      image.alt = photo.filename || `Photo of product #${photo.product_id}`;
      image.src = `/api/photo/${photo.photo_id}?size=${photo.image}`;
    } else {
      image.removeAttribute("src");
      emptyText.textContent = current ? "No photos linked to this product." : "Save a product to preview its photos.";
    }
    options.forEach((button, i) => button.setAttribute("aria-pressed", i === index));
  }
  image.onerror = () => {
    if (!image.hasAttribute("src")) return;
    image.hidden = true;
    empty.hidden = false;
    emptyText.textContent = "This file cannot be previewed in the browser.";
  };
  show(0);
}

function renderRecords() {
  const cards = recordTables.map(tableName => {
    const { columns, rows } = data.tables[tableName];
    const card = element("section", undefined, "card");
    const header = element("header", undefined, "record-header");
    const title = element("div");
    title.append(element("h2", label(tableName)), element("p", `${rows.length} ${rows.length === 1 ? "record" : "records"}`));
    const add = element("button", "Add");
    add.setAttribute("aria-label", `Add to ${tableName}`);
    add.addEventListener("click", () => openEditor(tableName));
    header.append(title, add);

    const scroll = element("div", undefined, "table-scroll");
    const table = element("table");
    table.setAttribute("aria-label", label(tableName));
    const headings = table.createTHead().insertRow();
    for (const column of columns) headings.append(element("th", label(column.name)));
    const body = table.createTBody();
    for (const row of rows) {
      const line = body.insertRow();
      line.tabIndex = 0;
      line.title = "Double-click or press Enter to edit";
      line.addEventListener("dblclick", () => openEditor(tableName, row));
      line.addEventListener("keydown", event => { if (event.key === "Enter") openEditor(tableName, row); });
      for (const column of columns) {
        const value = row[column.name];
        line.insertCell().textContent = value == null ? "—" : column.type === "BLOB" ? `${value} bytes` : value;
      }
    }
    if (!rows.length) {
      const empty = body.insertRow().insertCell();
      empty.colSpan = columns.length;
      empty.className = "empty-table";
      empty.textContent = "No records yet.";
    }
    scroll.append(table);
    card.append(header, scroll);
    return card;
  });
  byId("records").replaceChildren(...cards);
}

function openEditor(table, row) {
  const columns = data.tables[table].columns;
  edit = { table, id: row?.[columns[0].name] ?? null };
  byId("dialog-title").textContent = `${row ? "Edit" : "Add to"} ${table}`;
  byId("dialog-error").textContent = "";
  const fields = columns.map(column => {
    const field = element("div", undefined, "record-field");
    const heading = element("label", label(column.name));
    const input = element("input");
    input.name = column.name;
    input.id = `edit-${column.name}`;
    heading.htmlFor = input.id;
    input.disabled = Boolean(row && column.pk);
    input.required = Boolean(column.required);
    if (column.type === "BLOB") {
      input.type = "file";
      if (column.name === "image") {
        input.addEventListener("change", () => {
          if (input.files[0]) byId("edit-filename").value = input.files[0].name;
        });
      }
      if (row?.[column.name] != null) field.append(heading, input, element("small", "Leave empty to keep the current file."));
      else field.append(heading, input);
    } else {
      if (column.name === "product_id") {
        input.inputMode = "numeric";
        input.pattern = "-?[0-9]+";
      } else if (["INTEGER", "INT", "REAL"].includes(column.type)) {
        input.type = "number";
        input.step = column.type === "REAL" ? "any" : "1";
      }
      input.value = row?.[column.name] ?? "";
      field.append(heading, input);
    }
    return field;
  });
  byId("record-fields").replaceChildren(...fields);
  byId("record-dialog").showModal();
  fields[1].querySelector("input").focus();
}

function readFile(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result.split(",")[1]);
    reader.onerror = () => reject(new Error(`Could not read ${file.name}.`));
    reader.readAsDataURL(file);
  });
}

async function refreshData() {
  data = await request("/api/data");
  renderRecords();
  navigation();
}

byId("record-form").addEventListener("submit", async event => {
  event.preventDefault();
  const button = byId("save-record");
  button.disabled = true;
  byId("dialog-error").textContent = "";
  try {
    const { table, id } = edit;
    const values = {};
    let uploadName;
    for (const input of byId("record-fields").querySelectorAll("input:not(:disabled)")) {
      if (input.type === "file") {
        const file = input.files[0];
        if (!file) continue;
        values[input.name] = await readFile(file);
        if (input.name === "image") uploadName = file.name;
      } else values[input.name] = input.value.trim();
    }
    await request(`/api/table/${table}`, { id, values, upload_name: uploadName });
    await refreshData();
    renderKeywords();
    renderPhotos();
    byId("record-dialog").close();
    status("Record saved.");
  } catch (error) {
    byId("dialog-error").textContent = error.message;
  } finally {
    button.disabled = false;
  }
});
byId("cancel-edit").addEventListener("click", () => byId("record-dialog").close());

for (const field of Object.keys(lookupFields)) {
  autocomplete(byId(field), () => productOptions(field));
}
autocomplete(byId("keyword"), keywordOptions);
autocomplete(byId("filter-model"), () => productOptions("model_id"));
autocomplete(byId("filter-keyword"), keywordOptions);

byId("product-filters").addEventListener("submit", event => {
  event.preventDefault();
  if (!data) return;
  const model = byId("filter-model");
  const keyword = byId("filter-keyword");
  filters = {
    model: model.value.trim().toLowerCase(),
    modelId: model.dataset.choiceId,
    handle: byId("filter-handle").value,
    sold: byId("filter-sold").value,
    keyword: keyword.value.trim().toLowerCase(),
    exactKeyword: Boolean(keyword.dataset.choiceId)
  };
  const { products, index } = navigation();
  status();
  if (index < 0) showProduct(products[0] ?? null);
  if (!products.length) status("No products match these filters.");
});

byId("product-filters").addEventListener("reset", () => {
  filters = {};
  delete byId("filter-model").dataset.choiceId;
  delete byId("filter-keyword").dataset.choiceId;
  if (data) navigation();
  status();
});

byId("sold").addEventListener("change", toggleSaleFields);

byId("product-form").addEventListener("submit", async event => {
  event.preventDefault();
  if (!data) return;
  const button = byId("save-product");
  button.disabled = true;
  try {
    const values = {
      sold: byId("sold").checked ? 1 : 0,
      handle: byId("handle").checked ? 1 : 0
    };
    for (const name of productFields) {
      const input = byId(name);
      if (input.disabled) continue;
      if (input.value.trim() && name in lookupFields) {
        const option = selectedOption(input, productOptions(name));
        if (!option) throw new Error(`Select a ${lookupFields[name]} from the suggestions.`);
        values[name] = option.value;
      } else values[name] = input.value.trim();
    }
    const result = await request("/api/table/products", { id: current?.product_id ?? null, values });
    await refreshData();
    showProduct(data.tables.products.rows.find(row => row.product_id === result.id));
    status("Product saved.");
  } catch (error) {
    status(error.message, true);
  } finally {
    button.disabled = false;
  }
});

byId("keyword-form").addEventListener("submit", async event => {
  event.preventDefault();
  const input = byId("keyword");
  if (!current || !input.value.trim()) return;
  try {
    await request("/api/keyword", { product_id: current.product_id, keyword: input.value.trim() });
    await refreshData();
    input.value = "";
    renderKeywords();
    status("Keyword linked.");
  } catch (error) {
    status(error.message, true);
  }
});
byId("product-search").addEventListener("submit", event => {
  event.preventDefault();
  if (!data) return;
  const id = BigInt(byId("search-id").value).toString();
  const product = data.tables.products.rows.find(row => row.product_id === id);
  if (product) showProduct(product);
  else status("No product with that ID.", true);
});
byId("new-product").addEventListener("click", () => {
  if (!data) return;
  showProduct(null);
  byId("model_id").focus();
});
byId("previous").addEventListener("click", () => move(-1));
byId("next").addEventListener("click", () => move(1));

byId("product-qr").addEventListener("click", () => {
  if (!current) return;
  const id = current.product_id;
  const image = byId("qr-image");
  const download = byId("download-qr");
  const path = `/api/qr/${id}`;
  image.hidden = false;
  download.hidden = false;
  byId("qr-error").textContent = "";
  image.onerror = () => {
    image.hidden = true;
    download.hidden = true;
    byId("qr-error").textContent = "Could not generate the QR code.";
  };
  image.src = path;
  download.href = path;
  download.download = `cupbase-product-${id}.png`;
  byId("qr-title").textContent = `QR code for product #${id}`;
  byId("qr-dialog").showModal();
});
byId("close-qr").addEventListener("click", () => byId("qr-dialog").close());

refreshData().then(() => showProduct(null)).catch(error => status(error.message, true));
