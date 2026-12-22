"use strict";
const byId = (id) => document.getElementById(id);
const text = (id, value) => (byId(id).textContent = value);
const chosen = (name) => document.querySelector(`input[name="${name}"]:checked`).value;
const FIELDS = ["timestamp", "symbol", "open", "high", "low", "close", "volume"];
const LABELS = { timestamp: "Time", symbol: "Symbol", open: "Open", high: "High", low: "Low", close: "Close", volume: "Volume" };
const VALUES = ["open", "high", "low", "close", "volume"];

/** Each rule: its name in the table, and what it means in a sentence. */
const RULES = {
  duplicate_key: ["duplicate", "Another row has the same time and symbol. Nothing says which one is right, so both are set aside."],
  invalid_symbol: ["bad symbol", "The symbol is empty or has a character that is not allowed."],
  invalid_timestamp: ["unreadable time", "The time cannot be read as a date."],
  missing_numeric_value: ["missing value", "A price or the volume is missing."],
  non_finite_numeric_value: ["not a number", "A price or the volume is not a finite number."],
  invalid_ohlc_range: ["impossible prices", "The open and the close must lie between the low and the high."],
  negative_volume: ["negative volume", "A traded volume cannot be negative."],
  non_monotonic_timestamp: ["goes back in time", "This row comes after a later one for the same symbol."],
  non_positive_price: ["price not above zero", "A price must be above zero."],
};

let current = null, caseId = "duplicates", catalog = [], revision = 0, active, timer, selectedRow = null, selectedBar = null;

const number = (value) => (value === null ? "nothing" : typeof value === "number" ? value.toLocaleString("en-US", { maximumFractionDigits: 6 }) : String(value));
const plural = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`;
const month = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
const day = (iso) => month.format(new Date(iso));
const hour = (iso) => new Date(iso).toISOString().slice(11, 16);

function element(tag, content, attributes = {}) {
  const node = document.createElement(tag);
  if (content !== undefined) node.textContent = content;
  for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
  return node;
}
function download(name, type, content) {
  const url = URL.createObjectURL(new Blob([content], { type }));
  element("a", undefined, { href: url, download: name }).click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** A long timestamp may break between the date and the time, nowhere else. */
function breakable(cell) {
  const [date, time] = cell.textContent.split(/(?=T\d)/);
  if (time) cell.replaceChildren(element("span", date), document.createElement("wbr"), element("span", time));
  return cell;
}

/** The cells of a row that break its rules. */
function faults(row) {
  const marked = new Set(), value = Object.fromEntries(VALUES.map((field) => [field, Number(row.original[field])]));
  for (const rule of row.rule_codes) {
    if (rule === "duplicate_key") ["timestamp", "symbol"].forEach((field) => marked.add(field));
    if (rule === "invalid_timestamp" || rule === "non_monotonic_timestamp") marked.add("timestamp");
    if (rule === "invalid_symbol") marked.add("symbol");
    if (rule === "negative_volume") marked.add("volume");
    if (rule === "missing_numeric_value" || rule === "non_finite_numeric_value") VALUES.filter((field) => !Number.isFinite(value[field]) || row.original[field] === "").forEach((field) => marked.add(field));
    if (rule === "non_positive_price") VALUES.slice(0, 4).filter((field) => value[field] <= 0).forEach((field) => marked.add(field));
    if (rule === "invalid_ohlc_range") {
      for (const field of ["open", "close", "low"]) if (value[field] > value.high) marked.add(field).add("high");
      for (const field of ["open", "close"]) if (value[field] < value.low) marked.add(field).add("low");
    }
  }
  return marked;
}

function selectRow(id) {
  selectedRow = id;
  const row = current.rows.find((r) => r.row_id === id), marked = faults(row);
  for (const line of byId("inputRows").children) {
    const selected = Number(line.dataset.row) === id;
    line.classList.toggle("selected", selected);
    line.querySelector("button").setAttribute("aria-pressed", String(selected));
  }
  text("reason-title", row.rule_codes.length ? `Row ${id} is set aside` : `Row ${id} is stored`);
  // Not a number breaks the comparison of prices too: saying so once is enough.
  const rules = row.rule_codes.filter((rule) => rule !== "invalid_ohlc_range" || !row.rule_codes.includes("non_finite_numeric_value"));
  byId("selectedReason").replaceChildren(...(rules.length ? rules.map((rule) => element("p", RULES[rule]?.[1] ?? rule)) : [element("p", "It passes every rule.")]));
  byId("rowDetails").replaceChildren(...FIELDS.map((field) => {
    const line = element("tr"), read = row.normalized[field === "timestamp" ? "timestamp_utc" : field];
    line.append(element("th", LABELS[field], { scope: "row" }), breakable(element("td", row.original[field], marked.has(field) ? { class: "fault" } : {})), breakable(element("td", number(read))));
    return line;
  }));
}

function renderRows() {
  byId("inputRows").replaceChildren(...current.rows.map((row) => {
    const marked = faults(row), line = element("tr", undefined, { "data-row": row.row_id, class: row.disposition });
    const pick = element("button", String(row.row_id), { type: "button", "aria-label": `Row ${row.row_id}`, "aria-pressed": "false" }), first = element("th", undefined, { scope: "row" });
    first.append(pick);
    const rules = row.rule_codes.filter((rule) => rule !== "invalid_ohlc_range" || !row.rule_codes.includes("non_finite_numeric_value"));
    const decision = element("td", rules.length ? "Set aside" : "Stored", { class: "decision" });
    if (rules.length) decision.append(" ", element("small", rules.map((rule) => RULES[rule]?.[0] ?? rule).join(", ")));
    line.append(first, decision);
    for (const field of FIELDS) line.append(element("td", row.original[field], marked.has(field) ? { class: "fault" } : {}));
    line.addEventListener("click", () => selectRow(row.row_id));
    return line;
  }));
  const kept = current.rows.find((row) => row.row_id === selectedRow);
  selectRow((kept ?? current.rows.find((row) => row.rule_codes.length) ?? current.rows[0]).row_id);
}

/** Rows set aside that would have fallen between two times, for the selected symbol. */
const missingBetween = (start, end) => current.rows.filter((row) => {
  const time = row.normalized.timestamp_utc && Date.parse(row.normalized.timestamp_utc);
  return row.rule_codes.length && row.normalized.symbol === current.filters.symbol && time && time >= start && time < end;
});

/** The bar shown first: one that lost rows, otherwise the one built from the most rows. */
function mostTelling(bars) {
  const incomplete = bars.findIndex((bar) => missingBetween(Date.parse(bar.bar_start_utc), Date.parse(bar.bar_end_utc)).length);
  return incomplete >= 0 ? incomplete : bars.reduce((best, bar, i) => (bar.input_rows > bars[best].input_rows ? i : best), 0);
}

function selectBar(index) {
  selectedBar = index;
  byId("bars").querySelectorAll("[data-bar]").forEach((node) => node.setAttribute("aria-pressed", String(Number(node.dataset.bar) === index)));
  const bar = current.bars[index], daily = current.filters.interval === "1d";
  text("bar-title", `${bar.symbol}, ${day(bar.bar_start_utc)}${daily ? "" : `, ${hour(bar.bar_start_utc)} to ${hour(bar.bar_end_utc)}`}`);
  const missing = missingBetween(Date.parse(bar.bar_start_utc), Date.parse(bar.bar_end_utc)).map((row) => row.row_id), notes = [`Built from ${plural(bar.input_rows, "row")}. The values that make the bar are in bold.`];
  if (missing.length) notes.push(`${missing.length === 1 ? "Row" : "Rows"} ${missing.join(" and ")} also ${missing.length === 1 ? "belongs" : "belong"} here but ${missing.length === 1 ? "was" : "were"} set aside, so this bar is incomplete.`);
  if (bar.partial_query_boundary) notes.push("Your selection covers only part of it.");
  text("barDetails", notes.join(" "));
  const rows = bar.contributor_ids.map((id) => current.query.find((row) => row.row_id === id));
  const high = Math.max(...rows.map((row) => row.high)), low = Math.min(...rows.map((row) => row.low));
  const kept = (row, i, field) => (field === "open" ? i === 0 : field === "close" ? i === rows.length - 1 : field === "high" ? row.high === high : field === "low" ? row.low === low : true);
  const lines = rows.map((row, i) => {
    const line = element("tr");
    line.append(element("th", String(row.row_id), { scope: "row" }), ...VALUES.map((field) => element("td", number(row[field]), kept(row, i, field) ? { class: "kept" } : {})));
    return line;
  });
  const total = element("tr", undefined, { class: "total" });
  total.append(element("th", "Bar", { scope: "row" }), ...VALUES.map((field) => element("td", number(bar[field]))));
  byId("contributors").replaceChildren(...lines, total);
}

function drawBars() {
  const svg = byId("bars"), width = Math.max(280, svg.clientWidth), height = svg.clientHeight || 360;
  svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
  svg.replaceChildren();
  const add = (tag, attributes, label, parent = svg) => {
    const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
    for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, String(value));
    if (label !== undefined) node.textContent = label;
    parent.append(node);
    return node;
  };
  const step = current.filters.interval === "1d" ? 86_400_000 : 3_600_000;
  // Bars and rows set aside share the axis, so that a missing bar shows where it would have been.
  const start = Date.parse(current.filters.start), end = Date.parse(current.filters.end), missing = missingBetween(start, end);
  const times = [...current.bars.map((bar) => Date.parse(bar.bar_start_utc)), ...missing.map((row) => Math.floor(Date.parse(row.normalized.timestamp_utc) / step) * step)];
  if (!times.length) {
    add("text", { x: width / 2, y: height / 2, "text-anchor": "middle" }, "No stored row in this selection.");
    return;
  }
  const first = Math.min(...times), slots = Math.round((Math.max(...times) - first) / step) + 1;
  const left = 66, right = 12, top = 34, volumeHeight = 62, bottom = 48, volumeBase = height - bottom, priceBottom = volumeBase - volumeHeight - 30;
  const slot = (width - left - right) / slots, x = (time) => left + ((time - first) / step + 0.5) * slot;
  add("text", { x: 0, y: 14, class: "axis-title" }, "Price");
  add("text", { x: 0, y: priceBottom + 24, class: "axis-title" }, "Volume");
  if (current.bars.length) {
    const lows = Math.min(...current.bars.map((bar) => bar.low)), highs = Math.max(...current.bars.map((bar) => bar.high));
    const low = Math.floor(lows - 0.5), high = Math.ceil(highs + 0.5), y = (price) => top + ((high - price) / (high - low)) * (priceBottom - top);
    const every = [1, 2, 5, 10, 20, 50].find((s) => (high - low) / s <= 5) ?? 100;
    for (let price = Math.ceil(low / every) * every; price <= high; price += every) {
      add("line", { class: "grid-line", x1: left, x2: width - right, y1: y(price), y2: y(price) });
      add("text", { x: left - 8, y: y(price) + 4, "text-anchor": "end" }, number(price));
    }
    const most = Math.max(...current.bars.map((bar) => bar.volume), 1), body = Math.min(46, slot * 0.6);
    current.bars.forEach((bar, i) => {
      const at = x(Date.parse(bar.bar_start_utc)), tall = (bar.volume / most) * (volumeHeight - 16);
      const group = add("g", { class: `bar ${bar.close < bar.open ? "down" : "up"}`, role: "button", tabindex: 0, "data-bar": i, "aria-pressed": "false", "aria-label": `Bar of ${day(bar.bar_start_utc)}${step === 86_400_000 ? "" : ` at ${hour(bar.bar_start_utc)}`}: open ${number(bar.open)}, high ${number(bar.high)}, low ${number(bar.low)}, close ${number(bar.close)}, volume ${number(bar.volume)}` });
      add("rect", { class: "hit", x: at - slot / 2 + 1, y: top - 12, width: Math.max(2, slot - 2), height: volumeBase - top + 12 }, undefined, group);
      add("line", { class: "wick", x1: at, x2: at, y1: y(bar.high), y2: y(bar.low) }, undefined, group);
      add("rect", { class: "body", x: at - body / 2, y: y(Math.max(bar.open, bar.close)), width: body, height: Math.max(2, Math.abs(y(bar.open) - y(bar.close))) }, undefined, group);
      add("rect", { class: "volume", x: at - body / 2, y: volumeBase - tall, width: body, height: tall }, undefined, group);
      if (slot > 34) add("text", { x: at, y: volumeBase - tall - 5, "text-anchor": "middle" }, number(bar.volume), group);
      group.addEventListener("click", () => selectBar(i));
      group.addEventListener("keydown", (event) => {
        if (event.key !== "Enter" && event.key !== " ") return;
        event.preventDefault();
        selectBar(i);
      });
    });
  } else add("text", { x: left + (width - left) / 2, y: (top + priceBottom) / 2, "text-anchor": "middle" }, "Every row was set aside: no bar.");
  add("line", { class: "axis", x1: left, x2: width - right, y1: volumeBase, y2: volumeBase });
  const labels = Math.ceil(slots / Math.max(1, Math.floor((width - left - right) / 54)));
  for (let i = 0; i < slots; i += 1) {
    const time = first + i * step, iso = new Date(time).toISOString(), gone = missingBetween(Math.max(time, start), Math.min(time + step, end)).length;
    if (i % labels === 0) add("text", { x: x(time), y: volumeBase + 18, "text-anchor": "middle" }, step === 86_400_000 ? day(iso) : hour(iso));
    if (gone) {
      add("circle", { class: "gone", cx: x(time) - 28, cy: volumeBase + 34, r: 5 });
      add("text", { class: "gone-label", x: x(time) - 19, y: volumeBase + 38 }, `${gone} aside`);
    }
  }
}

function render() {
  const { report, query, bars, filters } = current;
  text("inputCount", report.input_rows);
  text("quarantinedCount", report.quarantined_rows);
  byId("quarantinedCount").classList.toggle("some", report.quarantined_rows > 0);
  text("acceptedCount", report.valid_rows);
  text("queryCount", query.length);
  text("queryLabel", `for ${filters.symbol}`);
  text("barCount", bars.length);
  text("barLabel", `${filters.interval === "1d" ? "daily" : "hourly"} bar${bars.length === 1 ? "" : "s"}`);
  renderRows();
  drawBars();
  if (bars.length) selectBar(selectedBar ?? mostTelling(bars));
  else {
    text("bar-title", "No bar");
    text("barDetails", "Choose another symbol or a longer period.");
    byId("contributors").replaceChildren();
  }
  text("storageSummary", `The ${plural(current.temporary_storage.stored_rows, "stored row")} went through ${plural(current.temporary_storage.partitions_written, "Parquet file")} and came back through a DuckDB query. The files are deleted after each run.`);
  byId("identity").replaceChildren(...[["File fingerprint (SHA-256)", current.fixture_sha256], ["Run fingerprint", current.run_id], ...(current.engine_revision === "unknown" ? [] : [["Version", current.engine_revision]])].flatMap(([name, value]) => [element("dt", name), element("dd", value)]));
  ["downloadReport", "downloadCsv"].forEach((id) => (byId(id).disabled = false));
}

function setState(state, message) {
  document.body.dataset.state = state;
  text("status", message);
}
/** Nothing stale stays beside a selection it does not belong to. */
function clear() {
  current = null;
  ["inputCount", "quarantinedCount", "acceptedCount", "queryCount", "barCount"].forEach((id) => text(id, "—"));
  ["inputRows", "rowDetails", "selectedReason", "bars", "contributors", "identity"].forEach((id) => byId(id).replaceChildren());
  ["reason-title", "bar-title", "barDetails", "storageSummary"].forEach((id) => text(id, ""));
}

async function run(repeat = false) {
  clearTimeout(timer);
  const before = current && JSON.stringify(current);
  active?.abort();
  active = new AbortController();
  const signal = active.signal, mine = ++revision;
  ["downloadReport", "downloadCsv"].forEach((id) => (byId(id).disabled = true));
  ["queryError", "runError", "repeatStatus"].forEach((id) => text(id, ""));
  setState("updating", "");
  try {
    const start = byId("start").value, end = byId("end").value;
    if (!start || !end) throw new Error("Enter both ends of the period.");
    if (end <= start) throw new Error("The end of the period must come after its start.");
    const utc = (value) => `${value.length === 16 ? `${value}:00` : value}Z`;
    if (Date.parse(utc(end)) - Date.parse(utc(start)) > 31 * 86_400_000) throw new Error("The period can last 31 days at most.");
    const response = await fetch("/demo/run", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ case_id: caseId, case_version: "v1", symbol: chosen("symbol"), interval: chosen("interval"), start: utc(start), end: utc(end) }),
      signal,
    });
    const data = await response.json();
    if (!response.ok) throw new Error(typeof data.detail === "string" ? data.detail : "The service refused this selection.");
    if (mine !== revision) return;
    current = data;
    render();
    setState("ready", `${plural(data.report.input_rows, "row")} read, ${data.report.quarantined_rows} set aside, ${plural(data.bars.length, "bar")}.`);
    if (repeat) text("repeatStatus", before === JSON.stringify(data) ? "Same rows, same decisions, same bars." : "The result differs from the previous one.");
  } catch (error) {
    if (mine !== revision || signal.aborted) return;
    clear();
    text(error instanceof TypeError ? "runError" : "queryError", error instanceof TypeError ? "The service does not answer. Try again in a moment." : error.message);
    setState("error", "No result.");
  }
}

function showCase() {
  for (const button of document.querySelectorAll("[data-case]")) button.setAttribute("aria-pressed", String(button.dataset.case === caseId));
  text("caseDescription", catalog.find((entry) => entry.case_id === caseId)?.description ?? "");
}
for (const button of document.querySelectorAll("[data-case]")) button.addEventListener("click", () => {
  caseId = button.dataset.case;
  selectedRow = null;
  selectedBar = null;
  showCase();
  run();
});
for (const input of document.querySelectorAll(".filters input")) input.addEventListener("input", () => {
  selectedBar = null;
  clearTimeout(timer);
  timer = setTimeout(run, input.type === "radio" ? 0 : 300);
});
byId("repeat").addEventListener("click", () => run(true));
byId("downloadReport").addEventListener("click", () => current && download("tickerflow-run.json", "application/json", JSON.stringify(current, null, 2)));
byId("downloadCsv").addEventListener("click", () => {
  if (!current) return;
  const columns = ["row_id", "timestamp_utc", "symbol", "open", "high", "low", "close", "volume", "source"], quote = (value) => `"${String(value).replaceAll('"', '""')}"`;
  download("tickerflow-accepted-query.csv", "text/csv", `${columns.join(",")}\n${current.query.map((row) => columns.map((column) => quote(row[column])).join(",")).join("\n")}\n`);
});
window.addEventListener("resize", () => {
  if (!current) return;
  drawBars();
  if (current.bars.length) selectBar(selectedBar);
});

showCase();
fetch("/demo/cases").then((response) => response.json()).then((data) => { catalog = data; showCase(); }).catch(() => {});
run();
