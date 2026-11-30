const byId = id => document.getElementById(id);
const productFields = ["product_id", "model_id", "production_date", "price", "sold_at", "sold_on", "customer_id", "storage_site_id"];
const lookupFields = { model_id: "model", sold_at: "venue", customer_id: "customer", storage_site_id: "storage site" };
const saleFields = ["sold_at", "sold_on", "customer_id"];
const recordTables = ["models", "venues", "customers", "keywords", "photos", "storage_sites"];
// data is the last server snapshot. current identifies the product whose draft is in the form.
let data;
let current = null;
let edit = null;
let filters = {};
let availableVenues = new Set();
let pendingSaveRefresh = null;
let savedDraft;
const restartForAvailability = "Restart Cupbase with python3 cupbase_web.py, then reload this page.";

async function request(path, body) {
  const options = body === undefined ? {} : {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body)
  };
  const response = await fetch(path, options);
  const result = await response.json();
  if (response.status === 404 && path.startsWith("/api/availability")) {
    throw new Error(restartForAvailability);
  }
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

const textObserver = new ResizeObserver(entries => {
  for (const { target } of entries) {
    const overflow = target.scrollWidth > target.clientWidth;
    target.toggleAttribute("data-overflow", overflow);
    target.setAttribute("aria-disabled", String(!overflow));
    target.tabIndex = overflow ? 0 : -1;
  }
});

function clippedText(value, field) {
  const button = element("button", value, "clipped-text");
  button.type = "button";
  button.tabIndex = -1;
  button.addEventListener("click", () => {
    if (button.scrollWidth <= button.clientWidth) return;
    byId("text-title").textContent = field;
    byId("text-content").textContent = value;
    byId("text-dialog").showModal();
  });
  textObserver.observe(button);
  return button;
}

function keywordParts(text) {
  // Split only at unquoted commas. Example: 'blue, "mug, large"' has two terms.
  const parts = [];
  let start = 0;
  let quoted = false;
  for (let index = 0; index < text.length; index++) {
    if (text[index] === '"') quoted = !quoted;
    else if (text[index] === "," && !quoted) {
      parts.push(text.slice(start, index));
      start = index + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

function keywordTerm(part) {
  // Inside a quoted term, two double quotes stand for one literal quote.
  const text = part.trim();
  return text.startsWith('"') ? text.slice(1).replace(/"$/, "").replaceAll('""', '"') : text;
}

function autocomplete(input, options, { commaSeparated = false } = {}) {
  // Read options on demand so new records appear after the next server refresh.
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
  const queryText = () => commaSeparated ? keywordTerm(keywordParts(input.value).at(-1)) : input.value;

  function close() {
    list.hidden = true;
    active = -1;
    input.setAttribute("aria-expanded", "false");
    input.removeAttribute("aria-activedescendant");
  }

  function pick(option) {
    if (commaSeparated) {
      const parts = keywordParts(input.value);
      const name = /[",]/.test(option.label) ? `"${option.label.replaceAll('"', '""')}"` : option.label;
      parts[parts.length - 1] = parts.length > 1 ? ` ${name}` : name;
      input.value = parts.join(",");
    } else {
      // The user sees a label such as "Studio Mug - Large". The form saves its model ID.
      input.value = option.label;
      input.dataset.choiceId = String(option.value);
    }
    close();
  }

  function show() {
    close();
    if (input.disabled) return;
    const query = queryText().trim().toLowerCase();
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

  // Keep the input focused until a mouse click can pick the suggestion.
  list.addEventListener("mousedown", event => event.preventDefault());
  input.addEventListener("focus", show);
  input.addEventListener("click", () => { if (!queryText().trim()) show(); });
  input.addEventListener("blur", close);
  input.addEventListener("input", () => {
    // Typing after a selection makes the previous ID stale.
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
      const option = matches[active];
      if (option) {
        pick(option);
        // In the editor, Return also saves or links the choice. Filters wait for a separate submit.
        if (input.form?.id !== "product-form" && input.id !== "keyword" && input.id !== "available_at") {
          event.preventDefault();
        }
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
  const sources = { model_id: "models", sold_at: "venues", customer_id: "customers", storage_site_id: "storage_sites" };
  const source = sources[field];
  const primaryKey = data.tables[source].columns[0].name;
  const rows = data.tables[source].rows;
  const venueNames = new Map();
  if (source === "venues") {
    for (const row of rows) {
      const name = (row.name?.trim() || "(unnamed)").toLowerCase();
      venueNames.set(name, (venueNames.get(name) ?? 0) + 1);
    }
  }
  const options = rows.map(row => {
    const value = row[primaryKey];
    if (source === "storage_sites") return { value, label: row.name };
    if (source === "models") {
      const model = row.name?.trim() || "(unnamed)";
      const size = row.size?.trim();
      return { value, label: size ? `${model} - ${size}` : model, detail: row.description };
    }
    const caption = name => `${name || "(unnamed)"} (#${value})`;
    if (source === "venues") {
      const name = row.name?.trim() || "(unnamed)";
      const date = String(row.date ?? "").trim();
      const label = venueNames.get(name.toLowerCase()) > 1 && date ? `${name} · ${date}` : name;
      return { value, label: caption(label), alternate: name };
    }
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

function filterOptionIds(field, text, selectedId) {
  if (selectedId) return new Set([selectedId]);
  if (!text) return null;
  return new Set(productOptions(field).filter(option => option.label.toLowerCase().includes(text))
    .map(option => String(option.value)));
}

function matchingProducts(activeFilters = filters) {
  const models = filterOptionIds("model_id", activeFilters.model, activeFilters.modelId);
  const venues = filterOptionIds("sold_at", activeFilters.venue, activeFilters.venueId);
  const keywordMatches = (activeFilters.keywords ?? []).map(term => {
    const exact = data.tables.keywords.rows.some(row => row.keyword.toLowerCase() === term);
    return new Set(data.links.filter(row => {
      const keyword = row.keyword.toLowerCase();
      return exact ? keyword === term : keyword.includes(term);
    }).map(row => row.product_id));
  });
  const matchesFlag = (value, choice) => !choice || (value === 1) === (choice === "1");
  return data.tables.products.rows.filter(row =>
    (!models || models.has(String(row.model_id))) &&
    (!venues || (row.available_at ?? []).some(id => venues.has(String(id)))) &&
    matchesFlag(row.handle, activeFilters.handle) &&
    matchesFlag(row.sold, activeFilters.sold) &&
    keywordMatches.every(matches => matches.has(row.product_id)));
}

function toggleSaleFields() {
  const sold = byId("sold").checked;
  for (const name of saleFields) byId(name).disabled = !sold;
  byId("available_at").disabled = sold;
  byId("storage_site_id").disabled = sold;
  byId("create-storage-site").disabled = sold;
  if (sold) {
    byId("available_at").value = "";
    delete byId("available_at").dataset.choiceId;
  }
  renderAvailability();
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
  if (!data || byId("product-form").inert) return;
  const { products, index } = navigation();
  const next = index >= 0 ? index + direction : direction > 0 ? 0 : products.length - 1;
  const id = products[next]?.product_id;
  if (id != null) leaveProduct(() => {
    showProduct(data.tables.products.rows.find(row => row.product_id === id) ?? null);
  });
}

function productDraft() {
  // Snapshot text and selected IDs, for example ["Studio Mug - Large", "7"].
  // Labels can be identical even when the selected records differ.
  const fields = [...productFields, "available_at"].map(name => {
    const input = byId(name);
    return input.disabled ? null : [input.value.trim(), input.dataset.choiceId];
  });
  // A saved unsold product writes venue tags immediately. New and reopened products stage them.
  const stagedVenues = !current || current.sold === 1 ? [...availableVenues].sort() : [];
  return JSON.stringify([fields, byId("sold").checked, byId("handle").checked, stagedVenues]);
}

function leaveProduct(action) {
  if (byId("product-form").inert || byId("save-product").disabled) return;
  if (productDraft() === savedDraft) {
    action();
    return;
  }
  const dialog = byId("unsaved-product");
  // Clear the previous choice so Escape on a reopened dialog keeps the draft.
  dialog.returnValue = "";
  dialog.addEventListener("close", async () => {
    const choice = dialog.returnValue;
    const canLeave = choice === "discard" || (choice === "save" && await saveProduct());
    if (canLeave) action();
  }, { once: true });
  dialog.showModal();
}

function showProduct(product) {
  current = product;
  availableVenues = new Set((product?.available_at ?? []).map(String));
  byId("available_at").value = "";
  delete byId("available_at").dataset.choiceId;
  byId("search-id").value = product?.product_id ?? "";
  byId("product_id").required = Boolean(product);
  byId("product_id").placeholder = product ? "Enter a unique ID" : "Auto if blank";
  byId("sold").checked = product?.sold === 1;
  byId("handle").checked = product?.handle === 1;
  byId("product-qr").disabled = !product;
  byId("add-product-photo").disabled = !product;
  for (const name of productFields) {
    const value = product?.sold !== 1 && saleFields.includes(name) ? null : product?.[name];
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
  // Capture the clean form after its inputs and enabled states have been set.
  savedDraft = productDraft();
  navigation();
  byId("keyword").value = "";
  renderKeywords();
  renderPhotos();
  status();
}

function removableTag(name, removeLabel, onRemove, disabled = false) {
  const tag = element("span", name, "tag");
  const remove = element("button", "×", "tag-remove");
  remove.type = "button";
  remove.disabled = disabled;
  remove.setAttribute("aria-label", removeLabel);
  remove.addEventListener("click", () => { if (!remove.disabled) onRemove(remove); });
  tag.append(remove);
  return tag;
}

function renderAvailability() {
  const sold = byId("sold").checked;
  byId("available_at").placeholder = sold ? "Unavailable once sold" : "Choose a venue";
  const venues = productOptions("sold_at");
  const tags = sold ? [] : [...availableVenues].map(id => {
    const name = venues.find(venue => String(venue.value) === id)?.label ?? `Venue #${id}`;
    return removableTag(name, `Remove ${name} from Available at`, () => updateAvailability(id, true));
  });
  byId("available-tags").replaceChildren(...tags);
}

async function updateAvailability(id, remove = false) {
  const save = byId("save-product");
  if (byId("sold").checked || save.disabled || pendingSaveRefresh) return false;
  const product = current;
  try {
    if (product && product.sold !== 1) {
      save.disabled = true;
      const path = remove ? "/api/availability/remove" : "/api/availability";
      const result = await request(path, { product_id: product.product_id, venue_id: id });
      product.available_at = result.available_at;
      const row = data.tables.products.rows.find(row => row.product_id === product.product_id);
      if (row) row.available_at = result.available_at;
      if (current === product) availableVenues = new Set(result.available_at.map(String));
      navigation();
    } else if (remove) availableVenues.delete(id);
    else availableVenues.add(id);
    if (current === product) renderAvailability();
    status();
    return true;
  } catch (error) {
    status(error.message, true);
    return false;
  } finally {
    save.disabled = false;
  }
}

function renderKeywords() {
  byId("keyword").disabled = !current;
  byId("keyword").placeholder = current
    ? "Type a keyword, then press Return" : "Save the product to add keywords";
  const tags = data.links.filter(row => row.product_id === current?.product_id);
  byId("keyword-tags").replaceChildren(...tags.map(row =>
    removableTag(row.keyword, `Remove ${row.keyword} from this product`, async remove => {
      remove.disabled = true;
      try {
        await request("/api/keyword/remove", row);
        data.links = data.links.filter(link =>
          link.product_id !== row.product_id || link.keyword !== row.keyword);
        renderKeywords();
        renderKeywordLibrary(byId("keyword-library"));
        navigation();
        status("Keyword removed.");
      } catch (error) {
        remove.disabled = false;
        status(error.message, true);
      }
    })));
}

function renderPhotos() {
  const photos = data.tables.photos.rows.filter(row => row.product_id === current?.product_id && row.image);
  const image = byId("photo-image");
  const empty = byId("photo-empty");
  const emptyText = empty.lastElementChild;
  const previous = byId("previous-photo");
  const next = byId("next-photo");
  let selected = 0;
  byId("photo-count").textContent = `${photos.length} photo${photos.length === 1 ? "" : "s"}`;
  byId("photo-options").hidden = photos.length < 2;

  function show(index) {
    selected = index;
    const photo = photos[index];
    image.hidden = !photo;
    empty.hidden = Boolean(photo);
    const filename = byId("photo-name");
    if (filename.firstElementChild) textObserver.unobserve(filename.firstElementChild);
    filename.replaceChildren(...(photo?.filename ? [clippedText(photo.filename, "Filename")] : []));
    if (photo) {
      image.alt = photo.filename || `Photo of product #${photo.product_id}`;
      image.src = `/api/photo/${photo.photo_id}?size=${photo.image}`;
    } else {
      image.removeAttribute("src");
      emptyText.textContent = current ? "No photos linked to this product." : "Save a product to preview its photos.";
    }
    previous.disabled = index === 0;
    next.disabled = index + 1 >= photos.length;
    byId("photo-position").textContent = photos.length > 1 ? `${index + 1} / ${photos.length}` : "";
  }
  previous.onclick = () => { if (selected > 0) show(selected - 1); };
  next.onclick = () => { if (selected + 1 < photos.length) show(selected + 1); };
  image.onerror = () => {
    if (!image.hasAttribute("src")) return;
    image.hidden = true;
    empty.hidden = false;
    emptyText.textContent = "This file cannot be previewed in the browser.";
  };
  show(0);
}

function renderKeywordLibrary(library) {
  const counts = new Map();
  for (const { keyword } of data.links) counts.set(keyword, (counts.get(keyword) ?? 0) + 1);
  const rows = [...data.tables.keywords.rows].sort((a, b) => a.keyword.localeCompare(b.keyword));
  library.replaceChildren(...rows.map(row => {
    const count = counts.get(row.keyword) ?? 0;
    const tag = element("button", undefined, "tag keyword-chip");
    tag.type = "button";
    tag.append(element("span", row.keyword, "keyword-name"), element("span", count, "keyword-count"));
    tag.setAttribute("aria-label", `Edit ${row.keyword}, used by ${count} ${count === 1 ? "product" : "products"}`);
    tag.addEventListener("click", () => openEditor("keywords", row));
    return tag;
  }));
  if (!rows.length) library.append(element("p", "No keywords yet.", "empty-table"));
}

function renderRecords() {
  const cards = recordTables.map(tableName => {
    const { columns, rows } = data.tables[tableName];
    const visibleColumns = tableName === "storage_sites" ? columns.slice(1) : columns;
    const card = element("section", undefined, "card");
    const header = element("header", undefined, "record-header");
    const title = element("div");
    title.append(element("h2", label(tableName)), element("p", `${rows.length} ${rows.length === 1 ? "record" : "records"}`));
    const add = element("button", "Add");
    add.setAttribute("aria-label", `Add to ${tableName}`);
    add.addEventListener("click", () => openEditor(tableName));
    header.append(title, add);

    if (tableName === "keywords") {
      const library = element("div", undefined, "table-scroll keyword-library");
      library.id = "keyword-library";
      renderKeywordLibrary(library);
      card.append(header, library);
      return card;
    }

    const scroll = element("div", undefined, "table-scroll");
    const table = element("table");
    table.setAttribute("aria-label", label(tableName));
    const headings = table.createTHead().insertRow();
    const actionHeading = element("th", undefined, "record-action");
    actionHeading.append(element("span", "Actions", "sr-only"));
    headings.append(actionHeading);
    for (const column of visibleColumns) headings.append(element("th", label(column.name)));
    const body = table.createTBody();
    for (const row of rows) {
      const line = body.insertRow();
      line.tabIndex = 0;
      line.title = "Double-click or press Enter to edit";
      line.addEventListener("dblclick", () => openEditor(tableName, row));
      line.addEventListener("keydown", event => {
        if (event.target === line && event.key === "Enter") openEditor(tableName, row);
      });
      const action = line.insertCell();
      action.className = "record-action";
      const editButton = element("button", "Edit", "record-edit");
      editButton.type = "button";
      editButton.setAttribute("aria-label", `Edit ${tableName} record #${row[columns[0].name]}`);
      editButton.addEventListener("click", () => openEditor(tableName, row));
      action.append(editButton);
      for (const column of visibleColumns) {
        const value = row[column.name];
        const cell = line.insertCell();
        if (typeof value === "string" && value) cell.append(clippedText(value, label(column.name)));
        else if (tableName === "photos" && column.name === "image" && value != null) {
          cell.textContent = `${Math.round(value / 1000)} KB`;
        }
        else cell.textContent = value == null ? "—" : column.type === "BLOB" ? `${value} bytes` : value;
      }
    }
    if (!rows.length) {
      const empty = body.insertRow().insertCell();
      empty.colSpan = visibleColumns.length + 1;
      empty.className = "empty-table";
      empty.textContent = "No records yet.";
    }
    scroll.append(table);
    card.append(header, scroll);
    return card;
  });
  const records = byId("records");
  for (const preview of records.querySelectorAll(".clipped-text")) textObserver.unobserve(preview);
  records.replaceChildren(...cards);
}

function openEditor(table, row, { productId, storageName } = {}) {
  if (pendingSaveRefresh || byId("product-form").inert) return;
  const columns = data.tables[table].columns;
  const visibleColumns = ["keywords", "storage_sites"].includes(table) ? columns.slice(1) : columns;
  edit = { table, id: row?.[columns[0].name] ?? null, fromProduct: storageName !== undefined };
  byId("erase-record").hidden = !row;
  byId("dialog-title").textContent = table === "storage_sites"
    ? `${row ? "Edit" : "Create"} storage site` : `${row ? "Edit" : "Add to"} ${table}`;
  byId("dialog-error").textContent = "";
  const fields = visibleColumns.map(column => {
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
        input.accept = "image/jpeg,image/png,image/gif,image/webp,image/bmp,image/avif,.heic,.heif";
      }
      if (row?.[column.name] != null) field.append(heading, input, element("small", "Leave empty to keep the current file."));
      else field.append(heading, input);
    } else {
      if (column.name === "product_id") {
        input.inputMode = "numeric";
        input.pattern = "-?[0-9]+";
      } else if (column.name === "filename") {
        input.readOnly = true;
        input.placeholder = "Assigned when the image is saved";
      } else if (["INTEGER", "INT", "REAL"].includes(column.type)) {
        input.type = "number";
        input.step = column.type === "REAL" ? "any" : "1";
      }
      input.value = row?.[column.name] ?? (column.name === "product_id" ? productId ?? "" : "");
      if (column.name === "name" && storageName !== undefined) input.value = storageName;
      field.append(heading, input);
    }
    return field;
  });
  byId("record-fields").replaceChildren(...fields);
  byId("record-dialog").showModal();
  const firstInput = productId != null ? byId("edit-image")
    : fields[visibleColumns[0].pk ? 1 : 0].querySelector("input");
  firstInput.focus();
}

byId("add-product-photo").addEventListener("click", () => {
  if (current) openEditor("photos", null, { productId: current.product_id });
});
byId("create-storage-site").addEventListener("click", () => {
  if (data) openEditor("storage_sites", null, { storageName: byId("storage_site_id").value.trim() });
});

function readFile(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result.split(",")[1]);
    reader.onerror = () => reject(new Error(`Could not read ${file.name}.`));
    reader.readAsDataURL(file);
  });
}

async function refreshData() {
  const snapshot = await request("/api/data");
  if (!snapshot.tables.storage_sites) throw new Error(restartForAvailability);
  data = snapshot;
  renderRecords();
  navigation();
}

function recordBusy(busy) {
  for (const id of ["save-record", "erase-record", "cancel-edit"]) byId(id).disabled = busy;
}

async function finishRecordEdit(message, afterRefresh) {
  byId("record-dialog").close();
  await refreshAfterSave(message, () => {
    renderAvailability();
    renderKeywords();
    renderPhotos();
    afterRefresh?.();
  });
}

async function retrySavedRefresh() {
  const button = byId("retry-refresh");
  if (!pendingSaveRefresh || button.disabled) return;
  const { message, afterRefresh } = pendingSaveRefresh;
  button.disabled = true;
  try {
    await refreshData();
    byId("product-form").inert = false;
    afterRefresh();
    pendingSaveRefresh = null;
    button.hidden = true;
    status(message);
  } catch {
    byId("product-form").inert = true;
    button.hidden = false;
    status(`${message} The view could not refresh. Use Retry refresh to update it.`);
  } finally {
    button.disabled = false;
  }
}

async function refreshAfterSave(message, afterRefresh) {
  // The POST has succeeded. Hold the form until it can reload the saved record and its final ID.
  // Retry refresh repeats the read. Resending a successful insert could create a second record.
  pendingSaveRefresh = { message, afterRefresh };
  byId("product-form").inert = true;
  status(message);
  await retrySavedRefresh();
}

byId("retry-refresh").addEventListener("click", retrySavedRefresh);

byId("record-form").addEventListener("submit", async event => {
  event.preventDefault();
  if (byId("save-record").disabled) return;
  recordBusy(true);
  byId("dialog-error").textContent = "";
  try {
    const { table, id, fromProduct } = edit;
    const values = {};
    let uploadName;
    // Omit unchosen files so editing another field keeps the existing photo.
    for (const input of byId("record-fields").querySelectorAll("input:not(:disabled):not([readonly])")) {
      if (input.type === "file") {
        const file = input.files[0];
        if (!file) continue;
        if (input.name === "image") {
          const preview = new Image();
          preview.src = URL.createObjectURL(file);
          try {
            await preview.decode();
          } catch {
            throw new Error("Choose an image that this browser can preview.");
          } finally {
            URL.revokeObjectURL(preview.src);
          }
          uploadName = file.name;
        }
        values[input.name] = await readFile(file);
      } else values[input.name] = input.value.trim();
    }
    const result = await request(`/api/table/${table}`, { id, values, upload_name: uploadName });
    await finishRecordEdit(fromProduct ? "Storage site created. Save the product to assign it." : "Record saved.",
      fromProduct ? () => {
        const site = productOptions("storage_site_id").find(option => option.value === result.id);
        if (!site) return;
        const input = byId("storage_site_id");
        input.value = site.label;
        input.dataset.choiceId = String(site.value);
      } : undefined);
  } catch (error) {
    byId("dialog-error").textContent = error.message;
  } finally {
    recordBusy(false);
  }
});
byId("cancel-edit").addEventListener("click", () => byId("record-dialog").close());
byId("record-dialog").addEventListener("cancel", event => {
  if (byId("save-record").disabled) event.preventDefault();
});
byId("erase-record").addEventListener("click", async () => {
  if (edit?.id == null || byId("erase-record").disabled) return;
  const { table, id } = edit;
  const note = table === "photos" ? " Any saved copy in photos/ will stay on disk." : "";
  if (!window.confirm(`Erase this record?${note}`)) return;
  recordBusy(true);
  byId("dialog-error").textContent = "";
  try {
    await request(`/api/table/${table}/erase`, { id });
    await finishRecordEdit("Record erased.");
  } catch (error) {
    byId("dialog-error").textContent = error.message;
  } finally {
    recordBusy(false);
  }
});

for (const field of Object.keys(lookupFields)) {
  autocomplete(byId(field), () => productOptions(field));
}
autocomplete(byId("keyword"), keywordOptions);
autocomplete(byId("filter-model"), () => productOptions("model_id"));
autocomplete(byId("filter-available"), () => productOptions("sold_at"));
autocomplete(byId("filter-keyword"), keywordOptions, { commaSeparated: true });
const availableOptions = () => productOptions("sold_at")
  .filter(venue => !availableVenues.has(String(venue.value)));
autocomplete(byId("available_at"), availableOptions);
byId("availability-form").addEventListener("submit", async event => {
  event.preventDefault();
  const input = byId("available_at");
  if (input.disabled || !input.value.trim()) return;
  const venue = selectedOption(input, availableOptions());
  if (!venue) {
    status("Choose a venue from the Available at suggestions.", true);
    return;
  }
  const value = input.value;
  if (await updateAvailability(String(venue.value)) && input.value === value) {
    input.value = "";
    delete input.dataset.choiceId;
  }
});

byId("product-filters").addEventListener("submit", event => {
  event.preventDefault();
  if (!data || byId("product-form").inert) return;
  const model = byId("filter-model");
  const venue = byId("filter-available");
  const keyword = byId("filter-keyword");
  const nextFilters = {
    model: model.value.trim().toLowerCase(),
    modelId: model.dataset.choiceId,
    venue: venue.value.trim().toLowerCase(),
    venueId: venue.dataset.choiceId,
    handle: byId("filter-handle").value,
    sold: byId("filter-sold").value,
    keywords: keywordParts(keyword.value).map(part => keywordTerm(part).toLowerCase()).filter(Boolean)
  };
  const apply = () => {
    filters = nextFilters;
    const { products, index } = navigation();
    status();
    if (index < 0) showProduct(products[0] ?? null);
    if (!products.length) status("No products match these filters.");
  };
  if (matchingProducts(nextFilters).some(row => row.product_id === current?.product_id)) apply();
  else leaveProduct(apply);
});

byId("product-filters").addEventListener("reset", event => {
  if (byId("product-form").inert) {
    event.preventDefault();
    return;
  }
  filters = {};
  delete byId("filter-model").dataset.choiceId;
  delete byId("filter-available").dataset.choiceId;
  if (data) navigation();
  status();
});

byId("sold").addEventListener("change", () => {
  if (byId("sold").checked && current?.sold !== 1) {
    const first = availableVenues.values().next().value;
    const venue = productOptions("sold_at").find(option => String(option.value) === first);
    if (venue) {
      const soldAt = byId("sold_at");
      soldAt.value = venue.label;
      soldAt.dataset.choiceId = String(venue.value);
    }
    const today = new Date();
    const month = String(today.getMonth() + 1).padStart(2, "0");
    const day = String(today.getDate()).padStart(2, "0");
    byId("sold_on").value = `${today.getFullYear()}-${month}-${day}`;
  }
  toggleSaleFields();
});

const productForm = byId("product-form");
productForm.addEventListener("keydown", event => {
  if (event.key !== "Enter" || event.defaultPrevented || event.isComposing || event.target.tagName !== "INPUT") return;
  event.preventDefault();
  if (!event.repeat && !productForm.inert && !byId("save-product").disabled) productForm.requestSubmit();
});

productForm.addEventListener("submit", event => {
  event.preventDefault();
  saveProduct();
});

async function saveProduct() {
  if (!data) return;
  const button = byId("save-product");
  if (button.disabled || productForm.inert || !productForm.reportValidity()) return;
  const focused = document.activeElement;
  button.disabled = true;
  productForm.inert = true;
  try {
    const available = byId("available_at");
    const sold = byId("sold").checked;
    let venue;
    if (!available.disabled && available.value.trim()) {
      venue = selectedOption(available, availableOptions());
      if (!venue) throw new Error("Choose a venue from the Available at suggestions, or clear the field.");
    }
    if ((venue || (sold && current?.sold !== 1)) && !data.supports_venue_on_save) {
      throw new Error(restartForAvailability);
    }
    const values = { sold: sold ? 1 : 0, handle: byId("handle").checked ? 1 : 0 };
    // available_at replaces the full list for a new or reopened product. venue_to_add adds the
    // venue still in the text box. A sold product sends null and the server clears its links.
    if (sold || !current || current.sold === 1) values.available_at = sold ? null : [...availableVenues];
    if (venue) values.venue_to_add = String(venue.value);
    for (const name of productFields) {
      const input = byId(name);
      // Omit disabled fields. In particular the last storage site stays recorded after a sale.
      if (input.disabled) continue;
      if (input.value.trim() && name in lookupFields) {
        const option = selectedOption(input, productOptions(name));
        if (!option && name === "storage_site_id") {
          throw new Error("Choose a storage site from the suggestions or use Create site.");
        }
        if (!option) throw new Error(`Select a ${lookupFields[name]} from the suggestions.`);
        values[name] = option.value;
      } else values[name] = input.value.trim();
    }
    // Find the old row by its original ID. The editable ID inside values can be different.
    const result = await request("/api/table/products", { id: current?.product_id ?? null, values });
    await refreshAfterSave(`Product #${result.id} saved.`, () => {
      const saved = data.tables.products.rows.find(row => row.product_id === result.id);
      if (saved) showProduct(saved);
      if (focused?.tagName === "INPUT" && productForm.contains(focused) && !focused.disabled) {
        focused.focus({ preventScroll: true });
      }
    });
    return !pendingSaveRefresh;
  } catch (error) {
    status(error.message, true);
  } finally {
    button.disabled = false;
    productForm.inert = Boolean(pendingSaveRefresh);
  }
}

byId("keyword-form").addEventListener("submit", async event => {
  event.preventDefault();
  const input = byId("keyword");
  if (!current || !input.value.trim() || productForm.inert) return;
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
  if (!data || productForm.inert) return;
  const id = BigInt(byId("search-id").value).toString();
  if (id === current?.product_id) return;
  if (data.tables.products.rows.some(row => row.product_id === id)) {
    leaveProduct(() => showProduct(data.tables.products.rows.find(row => row.product_id === id) ?? null));
  }
  else status("No product with that ID.", true);
});
byId("new-product").addEventListener("click", () => {
  if (!data || productForm.inert) return;
  leaveProduct(() => {
    showProduct(null);
    byId("model_id").focus();
  });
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

let venuePreview = null;
let venueMacroRemoves = false;

function resetVenuePreview() {
  venuePreview = null;
  byId("macro-plan").hidden = true;
  byId("macro-error").textContent = "";
  byId("apply-venue-macro").disabled = true;
}

function venueMacroBusy(busy) {
  for (const id of ["macro-venue", "macro-ids", "close-venue-macro", "preview-venue-macro"]) {
    byId(id).disabled = busy;
  }
  byId("apply-venue-macro").disabled = busy || !venuePreview?.body.confirmed.length;
}

function openVenueMacro(remove) {
  if (!data) return;
  venueMacroRemoves = remove;
  byId("venue-macro-title").textContent = remove ? "Remove all products from venue" : "Add products to venue";
  byId("macro-ids-label").hidden = remove;
  byId("macro-ids").hidden = remove;
  byId("macro-ids").required = !remove;
  const apply = byId("apply-venue-macro");
  apply.textContent = remove ? "Remove links" : "Apply";
  apply.classList.toggle("danger", remove);
  apply.classList.toggle("primary", !remove);
  const prompt = element("option", "Choose a venue");
  prompt.value = "";
  const options = productOptions("sold_at").map(venue => {
    const option = element("option", venue.label);
    option.value = String(venue.value);
    return option;
  });
  const select = byId("macro-venue");
  select.replaceChildren(prompt, ...options);
  select.value = "";
  byId("macro-ids").value = "";
  resetVenuePreview();
  byId("venue-macro").showModal();
}
byId("open-venue-macro").addEventListener("click", () => openVenueMacro(false));
byId("open-remove-venue-macro").addEventListener("click", () => openVenueMacro(true));
byId("macro-venue").addEventListener("change", resetVenuePreview);
byId("macro-ids").addEventListener("input", resetVenuePreview);
byId("close-venue-macro").addEventListener("click", () => byId("venue-macro").close());
byId("venue-macro").addEventListener("cancel", event => {
  if (byId("preview-venue-macro").disabled) event.preventDefault();
});

byId("venue-macro-form").addEventListener("submit", async event => {
  event.preventDefault();
  if (byId("preview-venue-macro").disabled) return;
  resetVenuePreview();
  const batch = { venue_id: byId("macro-venue").value };
  if (!venueMacroRemoves) batch.ids = byId("macro-ids").value;
  const endpoint = venueMacroRemoves ? "/api/macros/venue/remove" : "/api/macros/venue";
  venueMacroBusy(true);
  try {
    const plan = await request(`${endpoint}/preview`, batch);
    const groups = venueMacroRemoves ? { eligible: "Will remove" }
      : { eligible: "Will add", missing: "Missing", sold: "Sold", linked: "Already linked" };
    const details = Object.entries(groups).map(([key, heading]) =>
      element("li", `${heading} (${plan[key].length}) · ${plan[key].join(", ") || "None"}`));
    byId("macro-plan").replaceChildren(...details);
    byId("macro-plan").hidden = false;
    venuePreview = { endpoint, body: { ...batch, confirmed: plan.eligible } };
  } catch (error) {
    byId("macro-error").textContent = error.message;
  } finally {
    venueMacroBusy(false);
  }
});

byId("apply-venue-macro").addEventListener("click", async () => {
  if (byId("apply-venue-macro").disabled || !venuePreview?.body.confirmed.length) return;
  venueMacroBusy(true);
  try {
    const plan = await request(`${venuePreview.endpoint}/apply`, venuePreview.body);
    await refreshData();
    const saved = data.tables.products.rows.find(row => row.product_id === current?.product_id);
    if (saved && current.sold !== 1) {
      current.available_at = saved.available_at;
      availableVenues = new Set((saved.available_at ?? []).map(String));
      renderAvailability();
    }
    byId("venue-macro").close();
    const action = venueMacroRemoves ? "removed from" : "added to";
    status(`Venue ${action} ${plan.eligible.length} ${plan.eligible.length === 1 ? "product" : "products"}.`);
  } catch (error) {
    resetVenuePreview();
    byId("macro-error").textContent = error.message;
  } finally {
    venueMacroBusy(false);
  }
});

// Checkboxes store strings. The empty value corresponds to a NULL storage_site_id in SQLite.
const storageOptions = () => [...productOptions("storage_site_id"), { value: "", label: "No storage site" }];
let preparingStoragePrint = false;

function renderStorageList() {
  const selectedIds = new Set([...byId("storage-list-options").querySelectorAll("input:checked")]
    .map(input => input.value));
  const sites = storageOptions().filter(site => selectedIds.has(String(site.value)));
  const products = data.tables.products.rows.filter(row => row.sold !== 1);
  const models = new Map(productOptions("model_id").map(model => [String(model.value), model.label]));
  const includePhotos = byId("storage-list-photos").checked;
  const firstPhotos = new Map();
  if (includePhotos) {
    // The server sorts photos by ID, so the first image found is the first product photo.
    for (const photo of data.tables.photos.rows) {
      if (photo.image && !firstPhotos.has(photo.product_id)) firstPhotos.set(photo.product_id, photo);
    }
  }
  const results = byId("storage-list-results");
  results.replaceChildren();
  for (const site of sites) {
    const group = element("section");
    group.append(element("h3", site.label));
    const rows = products.filter(row => String(row.storage_site_id ?? "") === String(site.value));
    if (rows.length) {
      const table = element("table");
      table.setAttribute("aria-label", site.label);
      const headings = table.createTHead().insertRow();
      headings.append(element("th", "Product ID"), element("th", "Model"));
      if (includePhotos) headings.append(element("th", "Photo", "storage-photo"));
      const body = table.createTBody();
      for (const row of rows) {
        const line = body.insertRow();
        line.append(element("td", row.product_id), element("td", models.get(String(row.model_id)) ?? "—"));
        if (includePhotos) {
          const photo = firstPhotos.get(row.product_id);
          const cell = element("td", photo ? undefined : "No photo", "storage-photo");
          if (photo) {
            const image = element("img");
            image.alt = `Product #${row.product_id}`;
            image.onerror = () => { cell.textContent = "Unavailable"; };
            image.src = `/api/photo/${photo.photo_id}?size=${photo.image}`;
            cell.append(image);
          }
          line.append(cell);
        }
      }
      group.append(table);
    } else {
      group.append(element("p", "No unsold products."));
    }
    results.append(group);
  }
  byId("print-storage-list").disabled = preparingStoragePrint || !sites.length;
}

byId("open-storage-list").addEventListener("click", () => {
  if (!data) return;
  const options = byId("storage-list-options");
  options.replaceChildren(...storageOptions().map(site => {
    const checkbox = element("input");
    checkbox.type = "checkbox";
    checkbox.value = String(site.value);
    const label = element("label", undefined, site.value === "" ? "storage-unassigned" : undefined);
    label.append(checkbox, element("span", site.label));
    return label;
  }));
  byId("storage-list-photos").checked = false;
  renderStorageList();
  byId("storage-list-dialog").showModal();
});
byId("storage-list-options").addEventListener("change", renderStorageList);
byId("storage-list-photos").addEventListener("change", renderStorageList);
byId("print-storage-list").addEventListener("click", async () => {
  const button = byId("print-storage-list");
  if (button.disabled) return;
  const results = byId("storage-list-results");
  const first = results.firstElementChild;
  const report = byId("storage-print");
  preparingStoragePrint = true;
  button.disabled = true;
  // Print a copy of the selected results without the workspace or dialog controls.
  report.replaceChildren(element("h1", "Storage list"),
    ...[...results.children].map(group => group.cloneNode(true)));
  const cleanup = () => {
    document.body.classList.remove("printing-storage-list");
    report.replaceChildren();
    preparingStoragePrint = false;
    button.textContent = "Print";
    button.disabled = !results.children.length;
  };
  const images = [...report.querySelectorAll("img")];
  if (images.length) {
    // The print copy has its own images. Wait until they decode so preview can render them.
    button.textContent = "Preparing photos…";
    await Promise.all(images.map(image => image.decode().catch(() => {
      image.parentElement.textContent = "Unavailable";
    })));
  }
  // The user may close the dialog or change the selection while photos load.
  if (!byId("storage-list-dialog").open || results.firstElementChild !== first) {
    cleanup();
    return;
  }
  document.body.classList.add("printing-storage-list");
  window.addEventListener("afterprint", cleanup, { once: true });
  window.print();
});

refreshData().then(() => showProduct(null)).catch(error => status(error.message, true));
