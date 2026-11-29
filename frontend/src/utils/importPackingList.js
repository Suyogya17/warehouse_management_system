import { read, SSF, utils } from "xlsx";

const text = (value) => String(value ?? "").trim();
const heading = (value) => text(value).toUpperCase().replace(/[^A-Z0-9]+/g, "");
const number = (value) => {
  const input = text(value);
  if (typeof value !== "number" && !/^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$|^\.\d+$/.test(input)) return null;
  const parsed = Number(input.replace(/,/g, ""));
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
};

const columns = {
  article: "MODELNO",
  description: "DESCRIPTION",
  cartons: "CTN",
  perCarton: "QTYCTN",
  quantity: "TQTY",
  unit: "UNIT",
  price: "PRICE",
  amount: "AMOUNT",
  weightPerCarton: "1CTNKG",
  weight: "KG",
  note: "NOTE",
};

const units = { PRS: "pairs", PCS: "pcs", KG: "kg", SET: "set", DRUM: "drum", PKT: "pkt", ROLL: "roll" };

const dateInput = (value, date1904) => {
  if (typeof value === "number") {
    const parts = SSF.parse_date_code(value, { date1904 });
    value = parts ? [parts.y, parts.m, parts.d].map((part) => String(part).padStart(2, "0")).join("-") : "";
  }
  const iso = text(value).match(/^\d{4}-\d{2}-\d{2}$/)?.[0];
  if (!iso) return "";
  const date = new Date(iso);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === iso ? iso : "";
};

export function parseImportPackingList(bytes) {
  const workbook = read(bytes, { bookVBA: false, cellHTML: false, sheetRows: 1000 });
  const candidates = [];
  for (const sheetName of workbook.SheetNames) {
    const sheet = workbook.Sheets[sheetName];
    if (!sheet?.["!ref"]) continue;
    const range = utils.decode_range(sheet["!ref"]);
    if (range.e.c >= 60) continue;
    const rows = utils.sheet_to_json(sheet, {
      header: 1,
      defval: null,
      blankrows: true,
      range: { s: { r: 0, c: 0 }, e: range.e },
    });
    const headerIndex = rows.slice(0, 35).findIndex((row) => {
      const names = row.map(heading);
      return ["MODELNO", "DESCRIPTION", "CTN", "TQTY", "UNIT"].every((name) => names.includes(name));
    });
    if (headerIndex >= 0) candidates.push({ sheet, sheetName, rows, headerIndex });
  }

  if (candidates.length !== 1) {
    throw new Error(candidates.length
      ? "The workbook contains multiple packing lists. Save the shipment you want in its own workbook."
      : "Packing-list headers could not be found. Use the shipping format with Model No, Description, CTN, T Qty and Unit.");
  }

  const { sheet, sheetName, rows, headerIndex } = candidates[0];
  const indexes = Object.fromEntries(Object.entries(columns).map(([key, name]) => [
    key, rows[headerIndex].findIndex((value) => heading(value) === name),
  ]));
  const headerRows = rows.slice(0, headerIndex);
  const headerValue = (labels, direction) => {
    for (const row of headerRows) {
      const column = row.findIndex((value) => labels.includes(heading(value)));
      if (column >= 0) return row[column + direction];
    }
    return null;
  };
  const declaredCartons = number(headerValue(["TOTALCTN"], -1));
  const loadingDate = dateInput(headerValue(["LOADINGDATE"], -1), workbook.Workbook?.WBProps?.date1904);
  const warnings = [];
  if (!loadingDate) warnings.push("Check the loading date. A valid Excel date was not found.");
  const materialRows = [];
  const charges = [];
  let totals = {};
  let foundFooter = false;

  for (let index = headerIndex + 1; index < rows.length; index += 1) {
    const row = rows[index];
    const value = (key) => row[indexes[key]];
    const description = text(value("description"));
    const descriptionKey = heading(description);
    if (row.some((cell) => heading(cell) === "NAMESFORFREQUENTUSE")) break;
    if (descriptionKey === "TOTAL") {
      totals = { cartons: number(value("cartons")), weight: number(value("weight")), amount: number(value("amount")) };
      break;
    }
    if (/^(INSURANCE|LOADINGCHARGE|TOTALFREIGHT)$/.test(descriptionKey)) {
      foundFooter = true;
      const amount = number(value("amount"));
      if (amount !== null) charges.push(`${description}: RMB ${amount}`);
    }
    if (foundFooter) continue;
    if (!["description", "article", "cartons", "quantity", "weight", "note"].some((key) => text(value(key)))) continue;

    const modelMerge = (sheet["!merges"] || []).find(({ s, e }) =>
      s.c === indexes.article && e.c === s.c && s.r > headerIndex && s.r < index && e.r >= index
    );
    const article = text(value("article")) || (modelMerge ? text(rows[modelMerge.s.r]?.[indexes.article]) : "");
    const cartonQty = number(value("cartons"));
    const qtyPerCarton = number(value("perCarton"));
    const orderedQty = number(value("quantity")) ??
      (!text(value("quantity")) && cartonQty !== null && qtyPerCarton !== null ? cartonQty * qtyPerCarton : null);
    const rowNumber = index + 1;
    const rawUnit = text(value("unit"));
    const groupUnit = modelMerge ? text(rows[modelMerge.s.r]?.[indexes.unit]) : "";
    const sourceUnit = (rawUnit || groupUnit).split(/\s+/)[0];
    const price = number(value("price"));
    const amount = number(value("amount"));
    if (!rawUnit && groupUnit) warnings.push(`Row ${rowNumber}: review the unit copied from its merged model group.`);
    for (const key of ["cartons", "perCarton", "quantity", "price", "weightPerCarton", "weight"]) {
      if (text(value(key)) && number(value(key)) === null) {
        warnings.push(`Row ${rowNumber}: review the invalid value in ${text(rows[headerIndex][indexes[key]])}.`);
      }
    }
    if (orderedQty > 0 && cartonQty > 0 && qtyPerCarton > 0 &&
        Math.abs(orderedQty - cartonQty * qtyPerCarton) > 0.01) {
      warnings.push(`Row ${rowNumber}: total quantity differs from cartons × quantity per carton.`);
    }
    if (amount !== null && Math.abs(amount - (orderedQty || 0) * (price || 0)) > 0.01) {
      warnings.push(`Row ${rowNumber}: the saved line amount will be recalculated from quantity and rate. Excel shows ${amount}.`);
    }

    materialRows.push({
      source_row: rowNumber,
      material_name: description,
      article_code: article,
      carton_qty: cartonQty ?? "",
      qty_per_carton: qtyPerCarton ?? "",
      ordered_qty: orderedQty ?? "",
      unit: units[sourceUnit.toUpperCase()] || rawUnit || groupUnit,
      unit_price: price ?? "",
      price_currency: "RMB",
      weight_per_carton_kg: number(value("weightPerCarton")) ?? "",
      total_weight_kg: number(value("weight")) ?? "",
      notes: text(value("note")),
    });
  }

  if (!materialRows.length) throw new Error("This packing list has no material rows to import.");
  if (rows.length >= 1000) throw new Error("This packing list exceeds the 1,000-row preview limit.");
  const notes = [`Packing list: ${sheetName}`];
  if (totals.amount !== null && totals.amount !== undefined) notes.push(`Workbook total: RMB ${totals.amount}`);
  if (charges.length) notes.push(...charges);

  return {
    sheetName,
    warnings,
    declaredCartons: declaredCartons ?? totals.cartons ?? null,
    declaredWeight: totals.weight ?? null,
    details: {
      sender_name: text(headerValue(["SHIPPER", "SENDER"], 1)),
      loading_date: loadingDate,
      vehicle_no: text(headerValue(["VECHILENO", "VEHICLENO"], -1)),
      vehicle_size: text(headerValue(["VECHILESIZE", "VEHICLESIZE"], -1)),
      destination: text(headerValue(["TRANSIT", "DESTINATION"], -1)),
      notes: notes.join("\n"),
    },
    items: materialRows,
  };
}
